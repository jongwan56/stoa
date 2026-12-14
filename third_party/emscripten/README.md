# Emscripten runtime licenses

Emscripten compiles its own runtime into the WebAssembly modules the Web build ships: libheif-js's
`libheif-bundle.mjs` (libheif and libde265) and pdf.js's `jbig2`, `openjpeg` and `quickjs-eval`
modules and their `*_nowasm_fallback.js` builds. The files here are copied unchanged from the
Emscripten repository, and `tooling/licenses.ts` prints them in the notices.

| Component | In | License | File |
| --- | --- | --- | --- |
| Emscripten's JavaScript runtime and system library code (embind in libheif, emmalloc in pdf.js) | all | MIT OR NCSA | `LICENSE` |
| musl libc | all | MIT | `musl-COPYRIGHT-3.1.61` (libheif), `musl-COPYRIGHT-6.0` (pdf.js) |
| LLVM compiler-rt | all | Apache-2.0 WITH LLVM-exception, older code MIT OR NCSA | `compiler-rt-LICENSE.TXT` |
| LLVM libc++ and libc++abi | the C++ builds: libheif and jbig2 (PDFium) | Apache-2.0 WITH LLVM-exception | `libcxx-LICENSE.TXT`, `libcxxabi-LICENSE.TXT` |
| dlmalloc, Emscripten's default `malloc` | libheif | CC0-1.0 (public domain) | `dlmalloc-NOTICE` |

Which Emscripten built them:

- **libheif-js 1.23.5:** Emscripten 3.1.61, pinned by libheif-emscripten v1.23.5's workflow
  (`third_party/sources.json`). Its build sets no `MALLOC`, so dlmalloc is linked; its
  module holds libc++ and libc++abi type information and musl's error strings.
- **pdf.js decoders in pdfjs-dist 6.5.438:** built by Mozilla's `pdf.js.jbig2`, `pdf.js.openjpeg`
  and `pdf.js.quickjs` repositories from the `emscripten/emsdk:latest` image, which records no
  version; pdf.js took the builds between June and October 2026, when that image carried Emscripten
  5.0 or 6.0. Their link flags choose `-s MALLOC=emmalloc`. The license texts above are identical in
  every Emscripten release from 3.1.61 to 7.0.4, except musl's `COPYRIGHT`, which changed one
  contributor's name in 6.0.0; both versions are here.

Sources: `LICENSE`, `system/lib/libcxx/LICENSE.TXT`, `system/lib/libcxxabi/LICENSE.TXT`,
`system/lib/compiler-rt/LICENSE.TXT` and `system/lib/libc/musl/COPYRIGHT` at
[3.1.61](https://github.com/emscripten-core/emscripten/tree/3.1.61) (and the musl file at
[6.0.12](https://github.com/emscripten-core/emscripten/tree/6.0.12)); `dlmalloc-NOTICE` quotes
`system/lib/dlmalloc.c` at 3.1.61.

pdf.js's `qcms_bg.wasm` is not an Emscripten build: it is Rust, compiled with rustc 1.97.1 and
wasm-bindgen 0.2.126.

When libheif-js or pdfjs-dist changes, `licenses:check` asks for this to be checked again.
