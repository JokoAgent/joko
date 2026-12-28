#pragma once
#include <node_api.h>

#include <cmath>
#include <memory>
#include <new>
#include <vector>

// Front to back. Each row starts with a window in global screen coordinates,
// followed by its visible child rectangles. No titles, handles or input leases.
namespace {
struct CaptureLayout {
  std::vector<std::vector<double>> windows;
  size_t size = 0;
  bool full() const { return windows.size() >= 256 || size >= 2048; }

  bool add(bool child, double x, double y, double width, double height) {
    if (full() || !std::isfinite(x + y + width + height) || width < 3 || height < 3 ||
        width > 131072 || height > 131072 || std::abs(x) > 1048576 || std::abs(y) > 1048576) return false;
    if (child) {
      if (windows.empty() || windows.back().size() >= 4 * 129) return false;
    } else {
      windows.emplace_back();
    }
    windows.back().insert(windows.back().end(), {x, y, width, height});
    ++size;
    return true;
  }
};

void SampleLayout(CaptureLayout& layout);

struct LayoutWork {
  napi_async_work work = nullptr;
  napi_deferred completion = nullptr;
  CaptureLayout layout;
};

void SampleOffThread(napi_env, void* data) {
  auto& layout = static_cast<LayoutWork*>(data)->layout;
  try { SampleLayout(layout); } catch (...) { layout.windows.clear(); }
}

napi_value LayoutRows(napi_env env, const CaptureLayout& layout) {
  napi_value rows;
  if (napi_create_array_with_length(env, layout.windows.size(), &rows) != napi_ok) return nullptr;
  for (uint32_t i = 0; i < layout.windows.size(); ++i) {
    const auto& coordinates = layout.windows[i];
    napi_value row;
    if (napi_create_array_with_length(env, coordinates.size(), &row) != napi_ok) return nullptr;
    for (uint32_t j = 0; j < coordinates.size(); ++j) {
      napi_value number;
      if (napi_create_double(env, coordinates[j], &number) != napi_ok ||
          napi_set_element(env, row, j, number) != napi_ok) return nullptr;
    }
    if (napi_set_element(env, rows, i, row) != napi_ok) return nullptr;
  }
  return rows;
}

void CompleteLayout(napi_env env, napi_status status, void* data) {
  std::unique_ptr<LayoutWork> pending(static_cast<LayoutWork*>(data));
  if (!env) return;
  napi_delete_async_work(env, pending->work);
  napi_value result = status == napi_ok ? LayoutRows(env, pending->layout) : nullptr;
  if (!result && napi_create_array(env, &result) != napi_ok) return;
  napi_resolve_deferred(env, pending->completion, result);
}

napi_value CaptureWindowLayout(napi_env env, napi_callback_info) {
  std::unique_ptr<LayoutWork> pending(new (std::nothrow) LayoutWork());
  napi_value name, promise;
  if (!pending || napi_create_string_utf8(env, "JokoCaptureLayout", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      napi_create_promise(env, &pending->completion, &promise) != napi_ok ||
      napi_create_async_work(env, nullptr, name, SampleOffThread, CompleteLayout, pending.get(), &pending->work) != napi_ok ||
      napi_queue_async_work(env, pending->work) != napi_ok) {
    if (pending && pending->work) napi_delete_async_work(env, pending->work);
    napi_throw_error(env, nullptr, "Could not read the screen layout.");
    return nullptr;
  }
  pending.release();
  return promise;
}

bool ExportWindowLayout(napi_env env, napi_value exports) {
  napi_value fn;
  return napi_create_function(env, "captureWindowLayout", NAPI_AUTO_LENGTH, CaptureWindowLayout, nullptr, &fn) == napi_ok &&
      napi_set_named_property(env, exports, "captureWindowLayout", fn) == napi_ok;
}
}  // namespace
