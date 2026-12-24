# MacDock for GNOME Shell

**MacDock** is a macOS-inspired dock extension for GNOME Shell (tested on GNOME Shell 51 / Wayland), featuring modern **macOS 26 / Sequoia** aesthetics, smooth magnification, live window previews, interactive stacks, and deep customization.

---

## ✨ Features

### Core Dock & Navigation
* **Smooth Magnification:** Fluid cosine-based icon zooming on pointer hover.
* **Drag & Drop Reordering:** Reorder pinned favorites directly in the dock with a live placeholder gap, or drag an icon out of the dock to unpin it.
* **Smart Auto-Hide:** Modes include *Never*, *When a window covers it*, and *Always*. Automatically hides for fullscreen and vertically maximized windows.
* **Scroll Wheel Actions:** Scroll up/down over any running app icon (supports both mouse wheels and touchpad smooth scrolling) to cycle through its open windows.
* **Click to Minimize:** Clicking the currently focused application minimizes its windows.
* **Launch Bounce:** Smooth bounce animation when launching applications.
* **Workspaces & Multi-Monitor:**
  * *Isolate workspaces* (optional): Filter running indicators and window previews to the active workspace.
  * *Follow active monitor*: Dynamically move the dock to the monitor where the cursor is located.

### macOS 26 / Sequoia Visuals & Stacks
* **Liquid Glass Effect:** Dynamic glass panel with system-aware Light/Dark inner highlight borders, soft shadows, and optimized background blur (`Shell.BlurEffect`).
* **Downloads Stack:** A dedicated Downloads folder button next to the Trash icon that opens a macOS-style list popup showing recent downloads with file icons, left-aligned rows, hover effects, and an *Open in Files* shortcut.
* **Animated Glass Tooltips:** Smooth fade-in pill labels on icon hover.
* **Extra Section Spacers:** Optional wider spacing between favorites, running applications, and stacks.
* **Live Progress Bars & Badges:** Real-time progress bars and notification counters via both GNOME's `MessageTray` and the **Unity Launcher API (`com.canonical.Unity.LauncherEntry`)** DBus interface.
* **Window Previews:** Hover over a running app icon to see live thumbnail previews of its open windows with quick-close buttons.

---

## 📦 Installation & Update

### Using the Automated Script
1. Download `install_macdock_updates.sh`.
2. Open a terminal in the directory where the script is saved and run:
   ```bash
   chmod +x install_macdock_updates.sh
   ./install_macdock_updates.sh
   ```
   *The script automatically creates a backup of your existing extension, updates `extension.js`, `prefs.js`, and `gschema.xml`, compiles the GSettings schema, and enables system animations.*

3. **Log Out and Log In** (required on Wayland to load the updated extension code).

### Manual Schema Compilation
If you edit `schemas/org.gnome.shell.extensions.macdock.gschema.xml` manually, always recompile it:
```bash
glib-compile-schemas ~/.local/share/gnome-shell/extensions/macdock@gnel.local/schemas/
```

---

## ⚙️ Preferences

Open the extension settings window via terminal or the **Extensions** app:
```bash
gnome-extensions prefs macdock@gnel.local
```

| Section | Setting | Description |
| :--- | :--- | :--- |
| **Dock** | Position on screen | Bottom, Top, Left, or Right |
| | Size / Magnification | Base icon size (`32–80px`) and zoom factor (`1.1–2.0`) |
| | Automatically hide | Never, When a window covers it, or Always |
| **Windows & Apps** | Click active app to minimize | Toggle minimizing focused apps on click |
| | Double-click title bar | System-wide GNOME setting (Maximize / Minimize / None) |
| | Animate / Indicators / Recent | Toggle launch bounce, open dots, and up to 3 recent apps |
| **Appearance** | Glass opacity / Blur | Adjust translucency (`0.05–0.95`) and background blur |
| | Apps button position | Start or End of the dock |
| | Show Trash | Toggle the Trash icon |
| **Workspaces & Monitors** | Isolate workspaces | Show indicators/previews only for the current workspace |
| | Follow active monitor | Follow the mouse pointer across multiple displays |
| **macOS 26 / Sequoia** | Liquid Glass effect | Dynamic border highlights and adaptive theme tint |
| | Downloads Stack | Enable the recent downloads popup menu |
| | Animated glass tooltips | Fade-in pill tooltips on hover |
| | Extra section spacers | Wider separation between dock sections |
| | Live progress bars | Show DBus-driven progress bars under app icons |

---

## 🛠 Troubleshooting

* **Check extension status:**
  ```bash
  gnome-extensions info macdock@gnel.local
  ```
* **View live GNOME Shell logs for errors:**
  ```bash
  journalctl -f -o cat /usr/bin/gnome-shell | grep -i -E "macdock|JS ERROR"
  ```
* **Ensure animations are enabled (required for tooltips & zoom):**
  ```bash
  gsettings set org.gnome.desktop.interface enable-animations true
  ```
* **Changes not taking effect on Wayland:**
  Always perform a full **Log Out → Log In** after replacing `extension.js`.

---

## 📁 Extension Structure

```text
~/.local/share/gnome-shell/extensions/macdock@gnel.local/
├── extension.js
├── prefs.js
├── metadata.json
└── schemas/
    ├── org.gnome.shell.extensions.macdock.gschema.xml
    └── gschemas.compiled
```
