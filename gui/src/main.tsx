import { createRoot } from "react-dom/client";
import { installApiAuthFetch } from "./api";
import { mountDashboard } from "./i18n/bootstrap";
// Design system v2 entry: tokens, Tailwind utilities, and every legacy stylesheet in a lower
// `legacy` cascade layer, so migrated components win and unmigrated pages look unchanged.
import "./design/theme.css";

const isTray = window.location.hash.split("?")[0] === "#/tray";
if (isTray) installApiAuthFetch();
void mountDashboard(createRoot(document.getElementById("root")!), () => isTray ? import("./pages/Tray") : import("./App"));
