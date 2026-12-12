// Offline cross-check driver for the H3 W8A8 convrot projection
// (strix-halo-engine-lab src/h3/gemm). Loads one case (x bf16 [rows][k],
// w int8 [n][k], w_scale f32 [n]) and writes y bf16 [rows][n].
//
//   h3gemm_cmp CASE_DIR [--reps N] [--out y.bin]
//
// CASE_DIR holds x.bin / w.bin / ws.bin; defaults to y.bin. --reps > 0 prints
// the median kernel time (quantize + GEMM, the public linear() path).
#include <hip/hip_runtime.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "strix/hip/legacy_intrinsics.hpp"
#include "strix/hip/legacy_launch.hpp"
#include "h3/gemm/api.hpp"

namespace {

std::vector<std::uint8_t> slurp(const std::string& p) {
    std::FILE* f = std::fopen(p.c_str(), "rb");
    if (!f) { std::fprintf(stderr, "open %s: %s\n", p.c_str(), std::strerror(errno)); std::exit(2); }
    std::fseek(f, 0, SEEK_END);
    const long n = std::ftell(f);
    std::fseek(f, 0, SEEK_SET);
    std::vector<std::uint8_t> v(static_cast<std::size_t>(n));
    if (std::fread(v.data(), 1, v.size(), f) != v.size()) { std::fprintf(stderr, "read %s\n", p.c_str()); std::exit(2); }
    std::fclose(f);
    return v;
}

template <class T>
void upload(T** dev, const std::vector<std::uint8_t>& host) {
    if (hipMalloc(dev, host.size()) != hipSuccess) { std::fprintf(stderr, "hipMalloc %zu\n", host.size()); std::exit(2); }
    if (hipMemcpy(*dev, host.data(), host.size(), hipMemcpyHostToDevice) != hipSuccess) { std::fprintf(stderr, "memcpy\n"); std::exit(2); }
}

double now() { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return double(t.tv_sec) + double(t.tv_nsec) * 1e-9; }

}  // namespace

int main(int argc, char** argv) {
    using namespace strix::h3::gemm;
    if (argc < 2) { std::fprintf(stderr, "usage: %s CASE_DIR [--reps N] [--out file]\n", argv[0]); return 1; }
    const std::string dir = argv[1];
    std::string out = dir + "/y_strix.bin";
    unsigned reps = 0;
    for (int i = 2; i < argc; ++i) {
        const std::string s = argv[i];
        if (s == "--reps" && i + 1 < argc) reps = static_cast<unsigned>(std::atoi(argv[++i]));
        else if (s == "--out" && i + 1 < argc) out = argv[++i];
    }

    // header: rows, k, n as u32 (written by the python driver)
    const auto head = slurp(dir + "/shape.bin");
    if (head.size() != 12U) { std::fprintf(stderr, "shape.bin must be 12 bytes (rows,k,n u32)\n"); return 2; }
    std::uint32_t rows = 0, k = 0, n = 0;
    std::memcpy(&rows, head.data(), 4); std::memcpy(&k, head.data() + 4, 4); std::memcpy(&n, head.data() + 8, 4);

    const auto xh = slurp(dir + "/x.bin");
    const auto wh = slurp(dir + "/w.bin");
    const auto sh = slurp(dir + "/ws.bin");
    if (xh.size() != std::size_t(rows) * k * 2U || wh.size() != std::size_t(n) * k || sh.size() != std::size_t(n) * 4U) {
        std::fprintf(stderr, "size mismatch: x %zu (want %zu), w %zu (want %zu), ws %zu (want %zu)\n",
                     xh.size(), std::size_t(rows) * k * 2U, wh.size(), std::size_t(n) * k, sh.size(), std::size_t(n) * 4U);
        return 2;
    }

    std::uint16_t* dx = nullptr;
    std::int8_t* dw = nullptr;
    float* dws = nullptr;
    std::uint16_t* dy = nullptr;
    upload(&dx, xh);
    upload(&dw, wh);
    upload(&dws, sh);
    if (hipMalloc(&dy, std::size_t(rows) * n * 2U) != hipSuccess) { std::fprintf(stderr, "hipMalloc y\n"); return 2; }

    const Weights w{dw, dws, n, k};
    Workspace work(rows, k);
    linear(dx, k, rows, w, work, dy, n, nullptr);
    if (hipDeviceSynchronize() != hipSuccess) { std::fprintf(stderr, "first pass failed: %s\n", hipGetErrorString(hipGetLastError())); return 3; }
    std::printf("ok rows %u k %u n %u\n", rows, k, n);
    std::printf("flushed groups: %u\n", work.flush_count(nullptr));

    if (reps) {
        std::vector<double> t;
        for (unsigned i = 0; i < reps; ++i) {
            const double t0 = now();
            linear(dx, k, rows, w, work, dy, n, nullptr);
            if (hipDeviceSynchronize() != hipSuccess) { std::fprintf(stderr, "launch failed\n"); return 3; }
            t.push_back(now() - t0);
        }
        std::sort(t.begin(), t.end());
        const double med = t[t.size() / 2];
        const double ops = 2.0 * rows * n * k;
        std::printf("median %.3f ms = %.2f TOPS\n", med * 1e3, ops / (med * 1e12));
    }

    std::vector<std::uint8_t> yh(std::size_t(rows) * n * 2U);
    if (hipMemcpy(yh.data(), dy, yh.size(), hipMemcpyDeviceToHost) != hipSuccess) { std::fprintf(stderr, "memcpy y\n"); return 2; }
    std::FILE* f = std::fopen(out.c_str(), "wb");
    if (!f) { std::fprintf(stderr, "open %s\n", out.c_str()); return 2; }
    std::fwrite(yh.data(), 1, yh.size(), f);
    std::fclose(f);
    std::printf("wrote %s\n", out.c_str());
    return 0;
}
