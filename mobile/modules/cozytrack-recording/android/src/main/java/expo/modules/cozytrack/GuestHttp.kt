package expo.modules.cozytrack

import android.content.Context
import android.content.pm.ApplicationInfo
import android.util.AtomicFile
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * Native-only session cookies, scoped to one configured origin. No redirect
 * following, cookie headers on the JS bridge, or cookie-bearing S3 requests.
 */
class GuestHttp(
    private val context: Context,
    private val files: RecordingFiles,
    uploadStallMs: Long = 180_000
) {
    @Volatile private var origin: HttpUrl? = null
    @Volatile private var authenticatedClient: OkHttpClient? = null
    private val anonymousClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()
    // No limit on the whole upload: a long take on a slow connection can need
    // many minutes, and every retry starts over. Only a lack of progress fails it.
    // Allow for megabytes still draining from the phone's own network buffers.
    private val uploadClient = anonymousClient.newBuilder()
        .writeTimeout(uploadStallMs, TimeUnit.MILLISECONDS)
        .readTimeout(uploadStallMs, TimeUnit.MILLISECONDS)
        .build()
    private val anonymousApiClient = anonymousClient.newBuilder()
        .callTimeout(15, TimeUnit.SECONDS)
        .build()

    @Synchronized
    fun configure(value: String, allowDevelopmentHttp: Boolean) {
        val url = value.toHttpUrl()
        require(url.username.isEmpty() && url.password.isEmpty() &&
            url.encodedPath == "/" && url.query == null && url.fragment == null) {
            "Configure an API origin, not a URL containing credentials or a path"
        }
        val debug = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        require(url.isHttps || (debug && allowDevelopmentHttp &&
            url.host in listOf("localhost", "127.0.0.1", "::1", "10.0.2.2"))) {
            "Guest API requires HTTPS (development HTTP is loopback/emulator-only)"
        }
        origin = url
        val hash = MessageDigest.getInstance("SHA-256").digest(url.toString().toByteArray())
            .joinToString("") { "%02x".format(it) }
        val cookieFile = File(context.noBackupFilesDir, "cozytrack-guest-$hash.json")
        authenticatedClient = anonymousApiClient.newBuilder()
            .cookieJar(PrivateGuestCookieJar(url, cookieFile, files))
            .build()
    }

    fun request(
        value: String, method: String, headers: Map<String, String>, body: String?, credentials: String
    ): Map<String, Any> {
        val url = value.toHttpUrl()
        val configured = checkNotNull(origin) { "Configure the API origin before making requests" }
        require(url.scheme == configured.scheme && url.host == configured.host && url.port == configured.port &&
            url.username.isEmpty() && url.password.isEmpty() &&
            url.encodedPath.startsWith("/api/") && url.fragment == null) {
            "Refusing a request outside the configured Cozytrack API"
        }
        require(method in listOf("GET", "POST", "PATCH"))
        require(credentials in listOf("include", "omit"))
        val builder = Request.Builder().url(url)
        headers.forEach { (name, value) ->
            require(name.lowercase() in listOf("content-type", "x-cozytrack-recording-token")) {
                "Unsupported API request header"
            }
            builder.header(name, value)
        }
        val content = body?.toRequestBody("application/json".toMediaType())
        builder.method(method, if (method == "GET") null else content ?: "".toRequestBody())
        val client = if (credentials == "include") checkNotNull(authenticatedClient) else anonymousApiClient
        client.newCall(builder.build()).execute().use { response ->
            check(response.code !in 300..399) { "Cozytrack API redirects are not permitted" }
            // API bodies are metadata, never media. Bound a compromised/misconfigured origin.
            val data = checkNotNull(response.body).source().let { source ->
                check(!source.request(1_048_577)) { "Cozytrack API response is too large" }
                source.readUtf8()
            }
            return mapOf("status" to response.code, "body" to data)
        }
    }

    fun upload(id: String, value: String) {
        val url = value.toHttpUrl()
        val debug = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        require(url.isHttps || (debug && url.host in listOf("localhost", "127.0.0.1", "10.0.2.2"))) {
            "Recording upload requires an HTTPS presigned URL"
        }
        require(url.username.isEmpty() && url.password.isEmpty() && url.fragment == null)
        val recording = File(files.directory(id), "recording.webm")
        check(recording.isFile && recording.length() > 0) { "No finalized local WebM is available" }
        val createOnly = url.queryParameter("X-Amz-SignedHeaders")
            ?.split(";")?.contains("if-none-match") == true
        val builder = Request.Builder().url(url)
            .put(recording.asRequestBody("audio/webm".toMediaType()))
        if (createOnly) builder.header("If-None-Match", "*")
        // uploadClient has neither an authenticator nor any session CookieJar.
        uploadClient.newCall(builder.build()).execute().use { response ->
            check(response.isSuccessful || (createOnly && response.code == 412)) {
                "Recording PUT failed (HTTP ${response.code}); local files have been retained"
            }
        }
    }
}

private class PrivateGuestCookieJar(
    private val origin: HttpUrl,
    private val file: File,
    private val files: RecordingFiles
) : CookieJar {
    private var cookies: List<Cookie> = if (file.exists() || File("${file.path}.bak").exists()) {
        val values = org.json.JSONObject(
            AtomicFile(file).openRead().use { it.readBytes().toString(Charsets.UTF_8) }
        ).getJSONArray("cookies")
        (0 until values.length()).mapNotNull { Cookie.parse(origin, values.getString(it)) }
    } else emptyList()

    private fun acceptable(cookie: Cookie) =
        cookie.name.startsWith("cozytrack_guest_") && cookie.httpOnly &&
            cookie.domain == origin.host && cookie.expiresAt > System.currentTimeMillis()

    @Synchronized
    override fun saveFromResponse(url: HttpUrl, received: List<Cookie>) {
        val updated = cookies.toMutableList()
        received.forEach { cookie ->
            updated.removeAll { it.name == cookie.name && it.domain == cookie.domain && it.path == cookie.path }
            if (acceptable(cookie)) updated.add(cookie)
        }
        cookies = updated.filter(::acceptable)
        // JSONObject wrapper allows the shared atomic writer to validate the payload.
        files.writeJson(file, org.json.JSONObject().put("cookies", JSONArray(cookies.map { it.toString() })).toString())
    }

    @Synchronized
    override fun loadForRequest(url: HttpUrl): List<Cookie> =
        cookies.filter { acceptable(it) && it.matches(url) }
}
