declare module 'node:zlib' {
  export function inflateSync(buf: Uint8Array): Uint8Array;
}
