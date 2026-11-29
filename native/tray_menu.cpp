#include <windows.h>
#include <commctrl.h>
#include <algorithm>
#include <string>
#include <vector>

namespace {
constexpr COLORREF ink = RGB(14, 12, 15), paper = RGB(253, 246, 227);
constexpr COLORREF pink = RGB(255, 159, 243), honey = RGB(254, 202, 87);
struct Row { UINT type; std::wstring title; };
struct Popup {
    HMENU menu{};
    std::vector<Row> rows;
    unsigned dpi = 96;
    int px(int n) const { return MulDiv(n, dpi, 96); }

    void restore() {
        if (!menu) return;
        for (UINT i = 0; i < rows.size(); ++i) {
            MENUITEMINFOW m{sizeof(m)};
            m.fMask = MIIM_FTYPE | MIIM_DATA;
            m.fType = rows[i].type;
            SetMenuItemInfoW(menu, i, TRUE, &m);
        }
        rows.clear();
        menu = nullptr;
    }

    void open(HWND window, HMENU next) {
        restore();
        HIGHCONTRASTW hc{sizeof(hc)};
        if (SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(hc), &hc, 0) && (hc.dwFlags & HCF_HIGHCONTRASTON)) return;
        menu = next;
        dpi = GetDpiForWindow(window);
        for (int i = 0, count = GetMenuItemCount(menu); i < count; ++i) {
            wchar_t title[256]{};
            MENUITEMINFOW item{sizeof(item)};
            item.fMask = MIIM_STRING | MIIM_FTYPE;
            item.dwTypeData = title;
            item.cch = ARRAYSIZE(title);
            if (!GetMenuItemInfoW(menu, i, TRUE, &item)) { restore(); return; }
            rows.push_back({item.fType, title});
            item.fMask = MIIM_FTYPE | MIIM_DATA;
            item.fType = MFT_OWNERDRAW;
            item.dwItemData = rows.size();
            if (!SetMenuItemInfoW(menu, i, TRUE, &item)) { restore(); return; }
        }
    }
};

void fill(HDC dc, RECT rect, COLORREF color) {
    SetDCBrushColor(dc, color);
    FillRect(dc, &rect, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
}

void label(HDC dc, RECT rect, const wchar_t* text, int height, int weight) {
    HFONT font = CreateFontW(-height, 0, 0, 0, weight, FALSE, FALSE, FALSE,
        DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI");
    auto previous = SelectObject(dc, font);
    DrawTextW(dc, text, -1, &rect, DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
    SelectObject(dc, previous);
    DeleteObject(font);
}

void draw(const Popup& popup, const DRAWITEMSTRUCT& item) {
    const auto& row = popup.rows[item.itemData - 1];
    const bool header = item.itemData == 1, selected = (item.itemState & ODS_SELECTED) != 0;
    RECT r = item.rcItem;
    auto dc = item.hDC;
    const int saved = SaveDC(dc);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, ink);
    fill(dc, r, header ? pink : selected ? honey : paper);
    if (row.type & MFT_SEPARATOR) {
        fill(dc, {r.left + popup.px(12), r.top + popup.px(2), r.right - popup.px(12), r.top + popup.px(4)}, ink);
    } else {
        RECT text = r;
        text.left += popup.px(16);
        text.right -= popup.px(12);
        if (header) {
            RECT brand = text;
            brand.top += popup.px(3);
            brand.bottom = r.top + popup.px(30);
            label(dc, brand, L"VibeScreen", popup.px(20), FW_BOLD);
            text.top = brand.bottom;
            text.bottom -= popup.px(5);
            fill(dc, {r.left, r.bottom - popup.px(2), r.right, r.bottom}, ink);
        } else if (selected) {
            fill(dc, {r.left, r.top, r.left + popup.px(4), r.bottom}, ink);
        }
        label(dc, text, row.title.c_str(), popup.px(header ? 12 : 15), header ? FW_NORMAL : FW_SEMIBOLD);
    }
    RestoreDC(dc, saved);
}

LRESULT CALLBACK menuProc(HWND win, UINT msg, WPARAM w, LPARAM l, UINT_PTR, DWORD_PTR ref) {
    auto& popup = *reinterpret_cast<Popup*>(ref);
    if (msg == WM_INITMENUPOPUP) popup.open(win, reinterpret_cast<HMENU>(w));
    if (msg == WM_MEASUREITEM && l) {
        auto& item = *reinterpret_cast<MEASUREITEMSTRUCT*>(l);
        if (item.CtlType == ODT_MENU && item.itemData && item.itemData <= popup.rows.size()) {
            const bool divider = (popup.rows[item.itemData - 1].type & MFT_SEPARATOR) != 0;
            item.itemHeight = popup.px(divider ? 6 : item.itemData == 1 ? 56 : 35);
            item.itemWidth = popup.px(214);
            return TRUE;
        }
    }
    if (msg == WM_DRAWITEM && l) {
        auto& item = *reinterpret_cast<DRAWITEMSTRUCT*>(l);
        if (item.CtlType == ODT_MENU && reinterpret_cast<HMENU>(item.hwndItem) == popup.menu &&
            item.itemData && item.itemData <= popup.rows.size()) {
            draw(popup, item);
            return TRUE;
        }
    }
    if (msg == WM_UNINITMENUPOPUP && reinterpret_cast<HMENU>(w) == popup.menu) popup.restore();
    return DefSubclassProc(win, msg, w, l);
}
}

extern "C" __declspec(dllexport) DWORD RunTrayLoop(HWND window) {
    Popup popup;
    if (!window || GetWindowThreadProcessId(window, nullptr) != GetCurrentThreadId()) return ERROR_INVALID_WINDOW_HANDLE;
    if (!SetWindowSubclass(window, menuProc, 1, reinterpret_cast<DWORD_PTR>(&popup))) return ERROR_INVALID_FUNCTION;
    MSG msg{};
    int result;
    while ((result = GetMessageW(&msg, nullptr, 0, 0)) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    DWORD error = result < 0 ? GetLastError() : ERROR_SUCCESS;
    if (IsWindow(window)) RemoveWindowSubclass(window, menuProc, 1);
    return error;
}
