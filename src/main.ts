import { createApp } from "vue";
import "./ui/theme.css"; // 全窗口共享的设计 token（各窗口独立文档，只能靠入口统一注入）
import App from "./App.vue";

createApp(App).mount("#app");
