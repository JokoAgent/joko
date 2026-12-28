#pragma once
#include <node_api.h>

#include <cmath>
#include <cstdint>
#include <memory>
#include <new>
#include <utility>
#include <vector>

// Front to back. Each row starts with a window in global screen coordinates,
// followed by its visible child rectangles. No titles, handles or input leases.
namespace {
struct LayoutOwner {
  uintptr_t window;
  uint32_t pid;
  double x, y, width, height;
};

struct CaptureLayout {
  std::vector<std::vector<double>> windows;
  // X11 only. Each window has a parallel tree of parent indices and two
  // rectangle lists. Empty input and bounding shapes pass through to the back.
  std::vector<std::vector<std::vector<double>>> regions;
  std::vector<LayoutOwner> owners;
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
#if defined(_WIN32) || defined(__APPLE__)
void SampleElements(CaptureLayout& layout, const LayoutOwner& owner, double x, double y);
#endif

struct LayoutWork {
  napi_async_work work = nullptr;
  napi_deferred completion = nullptr;
  CaptureLayout layout;
  LayoutOwner owner{};
  double x = 0, y = 0;
};

void SampleOffThread(napi_env, void* data) {
  auto& pending = *static_cast<LayoutWork*>(data);
  try {
#if defined(_WIN32) || defined(__APPLE__)
    if (pending.owner.window) {
      SampleElements(pending.layout, pending.owner, pending.x, pending.y);
      return;
    }
#endif
    SampleLayout(pending.layout);
  } catch (...) { pending.layout.windows.clear(); }
}

napi_value QueueLayout(napi_env env, std::unique_ptr<LayoutWork> pending);

// Only Main retains this callback. It accepts a row in this snapshot, never
// a PID, handle or accessibility object chosen by a renderer.
napi_value CaptureElements(napi_env env, napi_callback_info info) {
  size_t count = 3;
  napi_value args[3];
  void* data = nullptr;
  uint32_t index = 0;
  double x = 0, y = 0;
  if (napi_get_cb_info(env, info, &count, args, nullptr, &data) != napi_ok || count != 3 || !data ||
      napi_get_value_uint32(env, args[0], &index) != napi_ok || napi_get_value_double(env, args[1], &x) != napi_ok ||
      napi_get_value_double(env, args[2], &y) != napi_ok || !std::isfinite(x + y)) {
    napi_throw_type_error(env, nullptr, "Invalid screenshot position.");
    return nullptr;
  }
  const auto& owners = *static_cast<std::vector<LayoutOwner>*>(data);
  if (index >= owners.size() || !owners[index].window || !owners[index].pid ||
      x < owners[index].x || y < owners[index].y ||
      x >= owners[index].x + owners[index].width || y >= owners[index].y + owners[index].height) {
    napi_value empty;
    napi_create_array(env, &empty);
    return empty;
  }
  std::unique_ptr<LayoutWork> pending(new (std::nothrow) LayoutWork());
  if (pending) {
    pending->owner = owners[index];
    pending->x = x;
    pending->y = y;
  }
  return QueueLayout(env, std::move(pending));
}

bool LayoutNumbers(napi_env env, const std::vector<double>& coordinates, napi_value* row) {
  if (napi_create_array_with_length(env, coordinates.size(), row) != napi_ok) return false;
  for (uint32_t j = 0; j < coordinates.size(); ++j) {
    napi_value number;
    if (napi_create_double(env, coordinates[j], &number) != napi_ok ||
        napi_set_element(env, *row, j, number) != napi_ok) return false;
  }
  return true;
}

napi_value LayoutRows(napi_env env, CaptureLayout& layout) {
  napi_value rows;
  if (napi_create_array_with_length(env, layout.windows.size(), &rows) != napi_ok) return nullptr;
  for (uint32_t i = 0; i < layout.windows.size(); ++i) {
    napi_value row;
    if (!LayoutNumbers(env, layout.windows[i], &row)) return nullptr;
    if (i < layout.regions.size()) {
      napi_value tree;
      const auto& shapes = layout.regions[i];
      if (napi_create_array_with_length(env, shapes.size(), &tree) != napi_ok) return nullptr;
      for (uint32_t j = 0; j < shapes.size(); ++j) {
        napi_value mask;
        if (!LayoutNumbers(env, shapes[j], &mask) || napi_set_element(env, tree, j, mask) != napi_ok) return nullptr;
      }
      if (napi_set_named_property(env, row, "regions", tree) != napi_ok) return nullptr;
    }
    if (napi_set_element(env, rows, i, row) != napi_ok) return nullptr;
  }
  if (!layout.owners.empty() && layout.owners.size() == layout.windows.size()) {
    auto* owners = new (std::nothrow) std::vector<LayoutOwner>(std::move(layout.owners));
    napi_value query;
    if (!owners || napi_create_function(env, "elements", NAPI_AUTO_LENGTH, CaptureElements, owners, &query) != napi_ok ||
        napi_add_finalizer(env, query, owners, [](napi_env, void* value, void*) {
          delete static_cast<std::vector<LayoutOwner>*>(value);
        }, nullptr, nullptr) != napi_ok) {
      delete owners;
      return rows;
    }
    napi_set_named_property(env, rows, "elements", query);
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

napi_value QueueLayout(napi_env env, std::unique_ptr<LayoutWork> pending) {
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

napi_value CaptureWindowLayout(napi_env env, napi_callback_info) {
  return QueueLayout(env, std::unique_ptr<LayoutWork>(new (std::nothrow) LayoutWork()));
}

bool ExportWindowLayout(napi_env env, napi_value exports) {
  napi_value fn;
  return napi_create_function(env, "captureWindowLayout", NAPI_AUTO_LENGTH, CaptureWindowLayout, nullptr, &fn) == napi_ok &&
      napi_set_named_property(env, exports, "captureWindowLayout", fn) == napi_ok;
}
}  // namespace
