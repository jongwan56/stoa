// libheif-js ships its WASM bundle without types; the Composer reads only its HEIF decoder.
declare module "libheif-js/libheif-wasm/libheif-bundle.mjs" {
  const libheif: () => Promise<unknown>;
  export default libheif;
}
