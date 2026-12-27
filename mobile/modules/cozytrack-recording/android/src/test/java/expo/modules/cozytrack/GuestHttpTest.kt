package expo.modules.cozytrack

import android.content.Context
import android.content.pm.ApplicationInfo
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29])
class GuestHttpTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val server = MockWebServer()
    private lateinit var files: RecordingFiles
    private lateinit var http: GuestHttp

    @Before
    fun setup() {
        context.applicationInfo.flags = context.applicationInfo.flags or ApplicationInfo.FLAG_DEBUGGABLE
        server.start()
        files = RecordingFiles(context)
        http = GuestHttp(context, files)
        http.configure(server.url("/").toString(), true)
    }

    @After
    fun cleanup() {
        server.shutdown()
    }

    @Test
    fun `httpOnly guest cookie persists natively and is absent from JS response`() {
        server.enqueue(MockResponse().setBody("""{"ok":true}""").addHeader(
            "Set-Cookie", "cozytrack_guest_session=private-capability; HttpOnly; Path=/; Max-Age=3600"
        ))
        val response = http.request(server.url("/api/auth/accept-invite").toString(), "POST", emptyMap(), "{}", "include")
        assertEquals(setOf("status", "body"), response.keys)
        assertNull(server.takeRequest().getHeader("Cookie"))
        val restarted = GuestHttp(context, files)
        restarted.configure(server.url("/").toString(), true)
        server.enqueue(MockResponse().setBody("""{"role":"guest"}"""))
        restarted.request(server.url("/api/auth/me").toString(), "GET", emptyMap(), null, "include")
        assertEquals("cozytrack_guest_session=private-capability", server.takeRequest().getHeader("Cookie"))
    }

    @Test
    fun `recording token request and file PUT do not carry guest cookies`() {
        server.enqueue(MockResponse().setBody("{}").addHeader(
            "Set-Cookie", "cozytrack_guest_session=private-capability; HttpOnly; Path=/; Max-Age=3600"
        ))
        http.request(server.url("/api/auth/accept-invite").toString(), "POST", emptyMap(), "{}", "include")
        server.takeRequest()
        server.enqueue(MockResponse().setBody("{}"))
        http.request(
            server.url("/api/upload/presign").toString(), "POST",
            mapOf("X-Cozytrack-Recording-Token" to "upload-only"), "{}", "omit"
        )
        val presign = server.takeRequest()
        assertNull(presign.getHeader("Cookie"))
        assertEquals("upload-only", presign.getHeader("X-Cozytrack-Recording-Token"))
        val id = UUID.randomUUID().toString()
        File(files.directory(id), "recording.webm").writeBytes(byteArrayOf(1, 2, 3))
        server.enqueue(MockResponse().setResponseCode(412))
        http.upload(id, server.url("/object?X-Amz-SignedHeaders=host%3Bif-none-match").toString())
        val upload = server.takeRequest()
        assertNull(upload.getHeader("Cookie"))
        assertNull(upload.getHeader("X-Cozytrack-Recording-Token"))
        assertEquals("*", upload.getHeader("If-None-Match"))
        files.remove(id)
    }

    @Test
    fun `API redirects and foreign origins fail without following them`() {
        MockWebServer().use { foreign ->
            foreign.start()
            server.enqueue(MockResponse().setResponseCode(307).addHeader("Location", foreign.url("/api/auth/me")))
            assertThrows(IllegalStateException::class.java) {
                http.request(server.url("/api/auth/me").toString(), "GET", emptyMap(), null, "include")
            }
            assertEquals(0, foreign.requestCount)
            assertThrows(IllegalArgumentException::class.java) {
                http.request(foreign.url("/api/auth/me").toString(), "GET", emptyMap(), null, "include")
            }
            assertEquals(0, foreign.requestCount)
        }
    }

    private fun uploadWithStallLimit(response: MockResponse, bytes: Int) {
        val id = UUID.randomUUID().toString()
        File(files.directory(id), "recording.webm").writeBytes(ByteArray(bytes))
        server.enqueue(response)
        try {
            GuestHttp(context, files, uploadStallMs = 1000).upload(id, server.url("/object").toString())
        } finally {
            files.remove(id)
        }
    }

    @Test
    fun `a slow upload may take as long as it needs while it makes progress`() {
        val started = System.nanoTime()
        uploadWithStallLimit(MockResponse().throttleBody(1_048_576, 300, TimeUnit.MILLISECONDS), 10 * 1_048_576)
        assertTrue(System.nanoTime() - started > 2_000_000_000L)
    }

    @Test
    fun `an upload that stops making progress fails`() {
        assertThrows(java.io.IOException::class.java) {
            uploadWithStallLimit(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE), 3)
        }
    }
}
