#include <windows.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <urlmon.h>
#include <wrl/client.h>
#include <algorithm>
#include <cstdio>
#include <cwchar>
#include <new>
#include <string>

using Microsoft::WRL::ComPtr;

namespace {

struct PreviewWindow {
  HWND owner;
  DWORD ownerPid;
  IPreviewHandler* handler;
  HBITMAP image = nullptr;
};

bool isOwnedWindow(HWND window, DWORD expectedPid) {
  DWORD pid = 0;
  return expectedPid != 0 && GetWindowThreadProcessId(window, &pid) != 0 && pid == expectedPid;
}

bool permitsPreview(PCWSTR path) {
  std::wstring url(32'768, L'\0');
  DWORD length = static_cast<DWORD>(url.size());
  ComPtr<IInternetSecurityManager> zones;
  DWORD zone = URLZONE_INVALID;
  return SUCCEEDED(UrlCreateFromPathW(path, url.data(), &length, 0))
      && SUCCEEDED(CoInternetCreateSecurityManager(nullptr, zones.GetAddressOf(), 0))
      && SUCCEEDED(zones->MapUrlToZone(url.c_str(), &zone, MUTZ_REQUIRESAVEDFILECHECK | MUTZ_DONT_USE_CACHE))
      && zone <= URLZONE_TRUSTED;
}

void paintThumbnail(HWND window, HBITMAP image) {
  PAINTSTRUCT paint{};
  const HDC screen = BeginPaint(window, &paint);
  const HDC memory = CreateCompatibleDC(screen);
  BITMAP bitmap{};
  RECT bounds{};
  if (memory && GetObjectW(image, sizeof(bitmap), &bitmap) && GetClientRect(window, &bounds)
      && bitmap.bmWidth > 0 && bitmap.bmHeight > 0) {
    const double scale = std::min(static_cast<double>(bounds.right) / bitmap.bmWidth,
        static_cast<double>(bounds.bottom) / bitmap.bmHeight);
    const int width = static_cast<int>(bitmap.bmWidth * scale);
    const int height = static_cast<int>(bitmap.bmHeight * scale);
    if (width > 0 && height > 0) {
      const auto previous = SelectObject(memory, image);
      SetStretchBltMode(screen, HALFTONE);
      SetBrushOrgEx(screen, 0, 0, nullptr);
      StretchBlt(screen, (bounds.right - width) / 2, (bounds.bottom - height) / 2, width, height,
          memory, 0, 0, bitmap.bmWidth, bitmap.bmHeight, SRCCOPY);
      SelectObject(memory, previous);
    }
  }
  if (memory) DeleteDC(memory);
  EndPaint(window, &paint);
}

LRESULT CALLBACK previewWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  if (message == WM_NCCREATE) {
    auto* creation = reinterpret_cast<CREATESTRUCTW*>(lParam);
    SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(creation->lpCreateParams));
  }
  auto* preview = reinterpret_cast<PreviewWindow*>(GetWindowLongPtrW(window, GWLP_USERDATA));
  if (preview && message == WM_SIZE) {
    RECT bounds{};
    if (preview->image) InvalidateRect(window, nullptr, TRUE);
    else if (preview->handler && GetClientRect(window, &bounds)) preview->handler->SetRect(&bounds);
  }
  if (preview && preview->image && message == WM_PAINT) {
    paintThumbnail(window, preview->image);
    return 0;
  }
  if (preview && message == WM_TIMER && !isOwnedWindow(preview->owner, preview->ownerPid)) {
    PostMessageW(window, WM_CLOSE, 0, 0);
  }
  if (message == WM_DESTROY) PostQuitMessage(0);
  return DefWindowProcW(window, message, wParam, lParam);
}

DWORD WINAPI closeOnInput(LPVOID window) {
  char input = 0;
  DWORD count = 0;
  const HANDLE pipe = GetStdHandle(STD_INPUT_HANDLE);
  if (pipe && pipe != INVALID_HANDLE_VALUE) {
    ReadFile(pipe, &input, 1, &count, nullptr);
    PostMessageW(static_cast<HWND>(window), WM_CLOSE, 0, 0);
  }
  return 0;
}

class PreviewFrame final : public IPreviewHandlerFrame {
 public:
  explicit PreviewFrame(HWND window) : window_(window) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** result) override {
    if (!result) return E_POINTER;
    *result = nullptr;
    if (id != IID_IUnknown && id != __uuidof(IPreviewHandlerFrame)) return E_NOINTERFACE;
    *result = static_cast<IPreviewHandlerFrame*>(this);
    AddRef();
    return S_OK;
  }

  ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&references_); }
  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG remaining = InterlockedDecrement(&references_);
    if (remaining == 0) delete this;
    return remaining;
  }

  HRESULT STDMETHODCALLTYPE GetWindowContext(PREVIEWHANDLERFRAMEINFO* info) override {
    if (!info) return E_POINTER;
    *info = {};
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE TranslateAccelerator(MSG* message) override {
    if (message && message->message == WM_KEYDOWN && message->wParam == VK_ESCAPE) {
      PostMessageW(window_, WM_CLOSE, 0, 0);
      return S_OK;
    }
    return S_FALSE;
  }

 private:
  HWND window_;
  LONG references_ = 1;
};

HRESULT initializePreview(IPreviewHandler* handler, PCWSTR path) {
  ComPtr<IInitializeWithStream> initializer;
  if (SUCCEEDED(handler->QueryInterface(IID_PPV_ARGS(initializer.GetAddressOf())))) {
    ComPtr<IStream> stream;
    const HRESULT result = SHCreateStreamOnFileEx(path, STGM_READ | STGM_SHARE_DENY_WRITE, 0, FALSE, nullptr, stream.GetAddressOf());
    return FAILED(result) ? result : initializer->Initialize(stream.Get(), STGM_READ);
  }
  ComPtr<IInitializeWithFile> file;
  if (SUCCEEDED(handler->QueryInterface(IID_PPV_ARGS(file.GetAddressOf())))) return file->Initialize(path, STGM_READ);
  ComPtr<IInitializeWithItem> item;
  const HRESULT result = handler->QueryInterface(IID_PPV_ARGS(item.GetAddressOf()));
  if (FAILED(result)) return result;
  ComPtr<IShellItem> shellItem;
  const HRESULT found = SHCreateItemFromParsingName(path, nullptr, IID_PPV_ARGS(shellItem.GetAddressOf()));
  return FAILED(found) ? found : item->Initialize(shellItem.Get(), STGM_READ);
}

ComPtr<IPreviewHandler> loadPreviewHandler(PCWSTR path) {
  const PCWSTR extension = PathFindExtensionW(path);
  wchar_t interfaceId[40]{}, handlerId[40]{};
  DWORD handlerIdLength = ARRAYSIZE(handlerId);
  if (!extension || !*extension
      || !StringFromGUID2(__uuidof(IPreviewHandler), interfaceId, ARRAYSIZE(interfaceId))
      || AssocQueryStringW(ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_SHELLEXTENSION, extension, interfaceId, handlerId, &handlerIdLength) != S_OK) return {};
  CLSID clsid{};
  ComPtr<IPreviewHandler> handler;
  if (FAILED(CLSIDFromString(handlerId, &clsid)) || FAILED(CoCreateInstance(clsid, nullptr, CLSCTX_LOCAL_SERVER | CLSCTX_INPROC_SERVER,
      IID_PPV_ARGS(handler.GetAddressOf()))) || FAILED(initializePreview(handler.Get(), path))) return {};
  return handler;
}

HBITMAP loadThumbnail(PCWSTR path) {
  ComPtr<IShellItemImageFactory> item;
  if (FAILED(SHCreateItemFromParsingName(path, nullptr, IID_PPV_ARGS(item.GetAddressOf())))) return nullptr;
  HBITMAP image = nullptr;
  const SIZE bounds{1280, 960};
  return SUCCEEDED(item->GetImage(bounds, SIIGBF_THUMBNAILONLY, &image)) ? image : nullptr;
}

int showPreview(HWND owner, DWORD ownerPid, PCWSTR path) {
  if (!isOwnedWindow(owner, ownerPid) || !permitsPreview(path)) return 1;
  auto handler = loadPreviewHandler(path);
  PreviewWindow state{owner, ownerPid, handler.Get()};
  WNDCLASSW titleWindow{};
  titleWindow.lpfnWndProc = previewWindowProc;
  titleWindow.hInstance = GetModuleHandleW(nullptr);
  titleWindow.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  titleWindow.hbrBackground = GetSysColorBrush(COLOR_WINDOW);
  titleWindow.lpszClassName = L"JokoFilePreview";
  if (!RegisterClassW(&titleWindow) || !isOwnedWindow(owner, ownerPid)) return 1;
  const HWND window = CreateWindowExW(WS_EX_TOOLWINDOW, titleWindow.lpszClassName, PathFindFileNameW(path),
      WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, 880, 620, owner, nullptr, titleWindow.hInstance, &state);
  if (!window) return 1;

  ComPtr<IObjectWithSite> site;
  ComPtr<IPreviewHandlerFrame> frame;
  frame.Attach(new (std::nothrow) PreviewFrame(window));
  if (handler && frame && SUCCEEDED(handler.As(&site))) site->SetSite(frame.Get());
  RECT bounds{};
  const bool rendering = handler && GetClientRect(window, &bounds) && SUCCEEDED(handler->SetWindow(window, &bounds))
      && SUCCEEDED(handler->DoPreview());
  if (!rendering && isOwnedWindow(owner, ownerPid)) {
    if (handler) handler->Unload();
    state.handler = nullptr;
    state.image = loadThumbnail(path);
  }
  bool ready = false;
  if ((rendering || state.image) && isOwnedWindow(owner, ownerPid) && SetTimer(window, 1, 200, nullptr)) {
    const HANDLE closeThread = CreateThread(nullptr, 0, closeOnInput, window, 0, nullptr);
    if (closeThread) {
      CloseHandle(closeThread);
      // The helper starts hidden to suppress its console. Windows can use
      // that startup setting instead of the first ShowWindow argument.
      ShowWindow(window, SW_SHOW);
      if (!IsWindowVisible(window) && isOwnedWindow(owner, ownerPid)) {
        ShowWindow(window, SW_SHOW);
      }
      ready = IsWindowVisible(window) && GetWindow(window, GW_OWNER) == owner && isOwnedWindow(owner, ownerPid);
    }
  }
  if (ready) {
    std::fputs("preview-ready\n", stdout);
    std::fflush(stdout);
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
      if (message.message == WM_KEYDOWN && message.wParam == VK_ESCAPE) break;
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
  }
  if (rendering) handler->Unload();
  if (site) site->SetSite(nullptr);
  if (IsWindow(window)) DestroyWindow(window);
  if (state.image) DeleteObject(state.image);
  return ready ? 0 : 1;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc != 4) return 2;
  wchar_t* end = nullptr;
  const auto handle = std::wcstoull(argv[1], &end, 10);
  if (handle == 0 || !end || *end != L'\0') return 2;
  const auto ownerPid = std::wcstoul(argv[2], &end, 10);
  if (ownerPid == 0 || !end || *end != L'\0') return 2;
  const auto owner = reinterpret_cast<HWND>(static_cast<UINT_PTR>(handle));
  if (FAILED(OleInitialize(nullptr))) return 2;
  const int result = showPreview(owner, ownerPid, argv[3]);
  OleUninitialize();
  return result;
}
