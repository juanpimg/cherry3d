// Raw data pointer of a wasm slice: Blood passes (ptr, len) to an extern
// service function; the C shim returns the pointer as u64 so the JS bridge can
// upload instance records straight from the store's contiguous buffer.
unsigned long long c3d_slice_ptr(const unsigned char *p, unsigned long n) {
    (void)n;
    return (unsigned long long)(unsigned long)p;
}
