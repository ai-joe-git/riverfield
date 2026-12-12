// Plain C ABI around the H3 W8A8 convrot projection
// (strix-halo-engine-lab src/h3/gemm, header-only) so ComfyUI can call it
// through ctypes without torch headers.
//
//   h3_gemm_launch(x, y, w, w_scale, rows, n, k, stream) -> 0 on success
//
// x: device bf16 [rows][k] contiguous, y: device bf16 [rows][n],
// w: device int8 [n][k] row-major, w_scale: device f32 [n].
// The quantiser runs inside (its fixed-point rotation + rowwise scale), so the
// caller passes unquantised activations.
#include <hip/hip_runtime.h>

#include <cstdint>
#include <cstdio>
#include <mutex>

#include "strix/hip/legacy_intrinsics.hpp"
#include "strix/hip/legacy_launch.hpp"
#include "h3/gemm/api.hpp"

namespace {

std::mutex g_mu;
strix::h3::gemm::Workspace* g_work = nullptr;
std::uint32_t g_rows = 0, g_k = 0;

// Largest k the H3 projections use (fc2). A workspace is reused across calls:
// one per (rows ceiling, k ceiling), grown only when a caller is bigger.
constexpr std::uint32_t kMaxK = 14336U;

int ensure_workspace(std::uint32_t rows, std::uint32_t k) {
    if (g_work && g_rows >= rows && g_k >= k) return 0;
    const std::uint32_t want_rows = g_rows > rows ? g_rows : rows;
    const std::uint32_t want_k = g_k > k ? g_k : k;
    delete g_work;
    g_work = nullptr;
    try {
        g_work = new strix::h3::gemm::Workspace(want_rows, want_k > kMaxK ? want_k : kMaxK);
    } catch (const std::exception& e) {
        std::fprintf(stderr, "h3_gemm: workspace: %s\n", e.what());
        return 2;
    }
    g_rows = want_rows;
    g_k = want_k > kMaxK ? want_k : kMaxK;
    return 0;
}

}  // namespace

extern "C" int h3_gemm_launch(void* x, void* y, const void* w, const void* w_scale,
                              std::uint32_t rows, std::uint32_t n, std::uint32_t k,
                              void* stream) {
    if (!x || !y || !w || !w_scale || rows == 0 || n == 0 || k == 0) return 1;
    if ((k % 256U) != 0U || (n % 256U) != 0U) return 1;
    std::lock_guard<std::mutex> lock(g_mu);
    if (ensure_workspace(rows, k) != 0) return 2;
    const strix::h3::gemm::Weights weights{
        static_cast<const std::int8_t*>(w), static_cast<const float*>(w_scale), n, k};
    try {
        strix::h3::gemm::linear(static_cast<const std::uint16_t*>(x), k, rows, weights, *g_work,
                                static_cast<std::uint16_t*>(y), n,
                                static_cast<hipStream_t>(stream));
    } catch (const std::exception& e) {
        std::fprintf(stderr, "h3_gemm: %s\n", e.what());
        return 3;
    }
    return 0;
}

extern "C" int h3_gemm_flush_count(void* stream) {
    std::lock_guard<std::mutex> lock(g_mu);
    if (!g_work) return -1;
    try {
        return static_cast<int>(g_work->flush_count(static_cast<hipStream_t>(stream)));
    } catch (...) {
        return -1;
    }
}

extern "C" void h3_gemm_release() {
    std::lock_guard<std::mutex> lock(g_mu);
    delete g_work;
    g_work = nullptr;
    g_rows = g_k = 0;
}
