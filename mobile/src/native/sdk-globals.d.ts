// Installed by @livekit/react-native's published encoder/decoder polyfill.
// Keep the mobile tsconfig DOM-free; these are the only encoding globals used.
declare class TextEncoder {
  encode(value: string): Uint8Array<ArrayBuffer>;
}
declare class TextDecoder {
  decode(value: Uint8Array): string;
}
