#include <filament/Material.h>

#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iterator>
#include <stdexcept>
#include <vector>

using Builder = filament::Material::Builder;

extern "C" const std::uint8_t fsr_original[], fsr_original_end[];
extern "C" const std::uint8_t fsr_split_original[], fsr_split_original_end[];

Builder& real_package(Builder*, const void*, std::size_t)
        asm("__real__ZN8filament8Material7Builder7packageEPKvm");
Builder& benchmark_package(Builder*, const void*, std::size_t)
        asm("__wrap__ZN8filament8Material7Builder7packageEPKvm");

namespace {
std::vector<char> candidate;
std::vector<char> split_candidate;
unsigned int easu_packages = 0;
unsigned int split_easu_packages = 0;
}

void load_candidate_material(const char* path, const char* split_path) {
    const auto read = [](const char* filename, std::vector<char>& destination) {
        std::ifstream stream(filename, std::ios::binary);
        destination.assign(std::istreambuf_iterator<char>(stream), {});
        if (destination.empty()) {
            throw std::runtime_error("Could not read the candidate Filament material");
        }
    };
    read(path, candidate);
    read(split_path, split_candidate);
}

void verify_easu_material(bool upscaling) {
    if (easu_packages != (upscaling ? 1u : 0u)
            || split_easu_packages > (upscaling ? 1u : 0u)) {
        throw std::runtime_error("Unexpected mobile EASU material load count");
    }
    std::puts(!upscaling ? "EASU_PATH native"
            : split_easu_packages ? "EASU_PATH split" : "EASU_PATH single");
}

Builder& benchmark_package(Builder* builder, const void* data, std::size_t size) {
    const auto stock_size = reinterpret_cast<std::uintptr_t>(fsr_original_end)
            - reinterpret_cast<std::uintptr_t>(fsr_original);
    const auto split_size = reinterpret_cast<std::uintptr_t>(fsr_split_original_end)
            - reinterpret_cast<std::uintptr_t>(fsr_split_original);
    const std::vector<char>* replacement = nullptr;
    if (size == stock_size && std::memcmp(data, fsr_original, size) == 0) {
        ++easu_packages;
        replacement = &candidate;
    } else if (size == split_size && std::memcmp(data, fsr_split_original, size) == 0) {
        ++split_easu_packages;
        replacement = &split_candidate;
    }
    if (!replacement) {
        return real_package(builder, data, size);
    }
    std::puts(replacement->empty() ? "EASU_PACKAGE stock" : "EASU_PACKAGE candidate");
    return replacement->empty() ? real_package(builder, data, size)
            : real_package(builder, replacement->data(), replacement->size());
}
