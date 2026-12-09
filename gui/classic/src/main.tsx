import { createRoot } from "react-dom/client";
import { installApiAuthFetch } from "./api";
import { mountDashboard } from "./i18n/bootstrap";
import "./styles.css";
import "./styles/usage-chart-accessibility.css";
import "./styles/sidebar-brand.css";
import "./styles/fast-rows-setting.css";
import "./styles/claude-desktop-mode-picker.css";
import "./styles/claude-first-party-bindings.css";
import "./styles/lazycodex-role-models.css";
import "./styles/claude-desktop-picker.css";
import "./styles/star-onboarding.css";
import "./styles/sidebar-zoom.css";
import "./styles/protocol-evidence.css";
import "./pages/tray.css";

const isTray = window.location.hash.split("?")[0] === "#/tray";
if (isTray) installApiAuthFetch();
void mountDashboard(createRoot(document.getElementById("root")!), () => isTray ? import("./pages/Tray") : import("./App"));
