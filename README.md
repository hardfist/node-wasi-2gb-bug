# Node.js WASI Bug: `CheckType<uint32_t>` rejects valid WASM i32 >= 2^31

## Summary

Node.js WASI implementation incorrectly validates `uint32_t` parameters from WASM. The `SlowCallback` in `src/node_wasi.cc` uses `value->IsUint32()` to check function arguments, but WASM `i32` values >= `0x80000000` become negative JavaScript Numbers (e.g., `-2147483648`), which fail the `IsUint32()` check. This causes all WASI syscalls to return `EINVAL` (errno 28) when memory pointers are at offsets >= 2GB.

**This bug exists on all Node.js versions** (22.x, 24.x, 25.x, and `main`).

## Environment

- Node.js: Any version (tested on v22.22.0, v24.14.1)
- OS: All (tested on macOS arm64)
- Memory: Requires ~2GB free RAM to run the reproduction

## Steps to Reproduce

```bash
node reproduce.mjs
```

The `reproduce.mjs` script is self-contained (WASM bytes are embedded). No build tools needed.

If you want to modify the WASM module, the source is in `test.wat`:
```bash
# Requires wat2wasm from https://github.com/WebAssembly/wabt
wat2wasm test.wat -o test.wasm
```

## Expected Behavior

```
  clock_time_get(result_ptr=0x00000000): errno=0 PASS
  clock_time_get(result_ptr=0x80000000): errno=0 PASS
```

Both calls should succeed. Offset `0x80000000` is a valid memory address within the module's 32769-page (2GB + 64KB) memory.

## Actual Behavior

```
  clock_time_get(result_ptr=0x00000000): errno=0 PASS
  clock_time_get(result_ptr=0x80000000): errno=28 FAIL
```

The second call fails with `EINVAL` because the pointer value `0x80000000` is rejected by parameter validation.

## Root Cause

In `src/node_wasi.cc`, `CheckType<uint32_t>` uses `value->IsUint32()`:

```cpp
template <>
bool CheckType<uint32_t>(Local<Value> value) {
  return value->IsUint32();
}
```

When WASM calls a WASI import with `i32.const 0x80000000`, V8 passes this to JavaScript as the Number `-2147483648` (because WASM i32 is a two's complement signed integer). `IsUint32()` returns `false` for negative numbers, so `SlowCallback` rejects the call and returns `EINVAL`:

```cpp
template <typename FT, FT F, typename R, typename... Args>
void WASI::WasiFunction<FT, F, R, Args...>::SlowCallback(
    const FunctionCallbackInfo<Value>& args) {
  // ...
  if (!CheckTypes<Args...>(args)) {
    args.GetReturnValue().Set(UVWASI_EINVAL);  // <-- bug triggers here
    return;
  }
  // ...
}
```

Note: `ConvertType<uint32_t>` already handles this correctly:
```cpp
template <>
uint32_t ConvertType(Local<Value> value) {
  return value.As<Uint32>()->Value();  // correctly wraps -2147483648 → 2147483648
}
```

So the validation is wrong, but the conversion would work fine if we got past the check.

## Suggested Fix

```cpp
template <>
bool CheckType<uint32_t>(Local<Value> value) {
  return value->IsUint32() || value->IsInt32();
}
```

This covers the full range of WASM i32 values:
- `0x00000000` to `0x7FFFFFFF`: positive, passes `IsUint32()` ✓
- `0x80000000` to `0xFFFFFFFF`: negative in JS, passes `IsInt32()` ✓

## Impact

Any WASM program using WASI with memory > 2GB will fail when pointers land at offsets >= `0x80000000`. This is a realistic scenario for programs that need large linear memory (e.g., compilers, bundlers).

### Additional regression on Node 23+

On Node 22 (before v22.10.0), some WASI functions happened to work via V8's Fast API path which bypasses `CheckType`. Starting from Node 23.0.0, [#54077](https://github.com/nodejs/node/pull/54077) changed `FastCallback` to use `HandleScope`, which prevents V8 from using the WASM→C++ fast path. Then [#54408](https://github.com/nodejs/node/pull/54408) completely broke the fast callback signature (fixed later in [#59600](https://github.com/nodejs/node/pull/59600)).

The net result on Node 24+: **all WASI functions go through `SlowCallback`**, making the `CheckType` bug affect every single WASI syscall (including `clock_time_get`, which worked on Node 22 via fast path).

| Version | Fast API works for WASI? | `clock_time_get` at offset >= 2^31 |
|---|---|---|
| Node 22 (< 22.10.0) | Yes (old `options.wasm_memory`) | ✅ via fast path |
| Node 22 (22.10.0 – 22.21.0) | No (broken by [#54408](https://github.com/nodejs/node/pull/54408)) | ❌ errno 28 |
| Node 22 (>= 22.21.1) | Yes (fixed by [#59600](https://github.com/nodejs/node/pull/59600)) | ✅ via fast path |
| Node 23+ / 24+ | No (`HandleScope` in FastCallback since [#54077](https://github.com/nodejs/node/pull/54077)) | ❌ errno 28 |

### Real-world reproduction

[Rspack](https://github.com/web-infra-dev/rspack) is a Rust-based JavaScript bundler compiled to `wasm32-wasi`. When configured with `WebAssembly.Memory({ initial: 32768 })` (2GB), it immediately panics on Node 24:

```
thread 'tokio-runtime-worker' panicked at library/std/src/sys/pal/wasip1/time.rs:18:10:
called Result::unwrap() on Err value: Errno { code: 28, name: "INVAL" }
```

The Rust standard library calls `clock_time_get` internally, and when the stack/heap are allocated above the 2GB boundary, the pointer argument triggers this bug.
