(module
  ;; Import WASI clock_time_get: (clock_id: u32, precision: u64, result_ptr: u32) -> errno
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock_time_get (param i32 i64 i32) (result i32)))

  ;; Memory: 32769 pages (2GB + 64KB). Offset 0x80000000 is valid and within bounds.
  (memory (export "memory") 32769)

  ;; Test 1: clock_time_get with result pointer at offset 0 (should pass on all versions)
  (func (export "test_clock_low") (result i32)
    (call $clock_time_get
      (i32.const 0)            ;; clock_id = CLOCK_REALTIME
      (i64.const 1000000)      ;; precision = 1ms
      (i32.const 0)            ;; result_ptr at offset 0
    )
  )
  ;; Test 2: clock_time_get with result pointer just below 2^31 (should pass)
  (func (export "test_clock_mid") (result i32)
    (call $clock_time_get
      (i32.const 0)            ;; clock_id = CLOCK_REALTIME
      (i64.const 1000000)      ;; precision = 1ms
      (i32.const 0x7FFFFFF0)   ;; result_ptr at offset 2^31 - 16 (max IsUint32 range)
    )
  )

  ;; Test 2: clock_time_get with result pointer at offset 0x80000000 (>= 2^31)
  ;; BUG: returns errno 28 (EINVAL) instead of 0
  (func (export "test_clock_high") (result i32)
    (call $clock_time_get
      (i32.const 0)            ;; clock_id = CLOCK_REALTIME
      (i64.const 1000000)      ;; precision = 1ms
      (i32.const 0x80000000)   ;; result_ptr at offset 2^31 (valid, within memory bounds)
    )
  )

  ;; Required by WASI
  (func (export "_start"))
)
