// Minimal reproduction: Node.js WASI rejects valid WASM memory offsets >= 2^31
//
// Bug: src/node_wasi.cc CheckType<uint32_t> uses value->IsUint32() to validate
// WASM i32 parameters. WASM i32 values >= 0x80000000 become negative JS Numbers,
// which fail IsUint32(), causing SlowCallback to return EINVAL (errno 28).
//
// Usage: node reproduce.mjs
// Requires: Node.js >= 22 and ~2GB free memory

import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";

// Load pre-compiled WASM module from test.wasm (source: test.wat)
// - Imports wasi_snapshot_preview1.clock_time_get
// - Memory: 32769 pages (2GB + 64KB)
// - test_clock_low():  calls clock_time_get with result_ptr = 0x00000000
// - test_clock_mid():  calls clock_time_get with result_ptr = 0x7FFFFFF0 (just below 2^31)
// - test_clock_high(): calls clock_time_get with result_ptr = 0x80000000 (>= 2^31)
const WASM_BYTES = readFileSync(new URL("test.wasm", import.meta.url));

console.log(`Node.js ${process.version} (${process.platform} ${process.arch})\n`);
console.log("WASM module: memory = 32769 pages (2GB + 64KB)");
console.log("Testing WASI clock_time_get with different result pointer offsets:\n");

const wasi = new WASI({ version: "preview1" });
const module = await WebAssembly.compile(WASM_BYTES);
const instance = await WebAssembly.instantiate(module, wasi.getImportObject());

// Use start() if _start is exported, otherwise initialize()
if (instance.exports._start) {
  // Wrap to catch proc_exit(0)
  try { wasi.start(instance); } catch {}
} else {
  wasi.initialize(instance);
}

// Test 1: pointer at offset 0 (always works)
const errno_low = instance.exports.test_clock_low();
console.log(
  `  clock_time_get(result_ptr=0x00000000): errno=${errno_low}` +
    ` ${errno_low === 0 ? "PASS" : "FAIL"}`
);

// Test 2: pointer just below 2^31 boundary (should always pass)
const errno_mid = instance.exports.test_clock_mid();
console.log(
  `  clock_time_get(result_ptr=0x7FFFFFF0): errno=${errno_mid}` +
    ` ${errno_mid === 0 ? "PASS" : "FAIL"}`
);

// Test 3: pointer at offset 0x80000000 (BUG: returns errno 28)
const errno_high = instance.exports.test_clock_high();
console.log(
  `  clock_time_get(result_ptr=0x80000000): errno=${errno_high}` +
    ` ${errno_high === 0 ? "PASS" : "FAIL"}`
);

console.log();

if (errno_high !== 0) {
  console.log("BUG: clock_time_get returns EINVAL (28) for valid pointer >= 2^31");
  console.log();
  console.log("Root cause: src/node_wasi.cc SlowCallback validates uint32_t args with");
  console.log("  CheckType<uint32_t> which uses value->IsUint32().");
  console.log("WASM i32 value 0x80000000 becomes JS Number -2147483648,");
  console.log("  and Number(-2147483648).IsUint32() === false → returns EINVAL.");
  console.log();
  console.log("Suggested fix in src/node_wasi.cc:");
  console.log("  template <> bool CheckType<uint32_t>(Local<Value> value) {");
  console.log("    return value->IsUint32() || value->IsInt32();");
  console.log("  }");
  process.exit(1);
} else {
  console.log("All tests passed.");
}
