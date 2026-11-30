import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("找不到挂载点 #root");

// 不用 StrictMode：顶部健康区与扫码轮询会重复发请求，真会被面板限流拒掉。
createRoot(root).render(<App />);