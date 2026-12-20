// KetCode V4.1 — renderer entry. The UI is a 1:1 port of prototype/index.html
// (same ids/classes/layout), wired to the real keystore + chat via the preload bridge.
import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./components/cat/cat.css";
import { App } from "./app.jsx";

createRoot(document.getElementById("root")).render(<App />);
