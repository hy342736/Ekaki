import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const command = "Ekaki.SendWorkflow";

async function sendWorkflow() {
  const toast = app.extensionManager.toast;
  try {
    const { workflow, output } = await app.graphToPrompt();
    if (!workflow?.nodes?.length || !Object.keys(output).length) {
      throw new Error("当前画布没有可执行节点。");
    }
    const response = await api.fetchApi("/ekaki/bridge/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow, output }),
    });
    if (!response.ok) throw new Error(`本机 Bridge 返回 HTTP ${response.status}`);
    toast.add({
      severity: "success", summary: "画布已发送",
      detail: "请在 5 分钟内到 Ekaki 的「自定义工作流」接收。再次发送会替换待接收的画布。",
      life: 6000,
    });
  } catch (error) {
    toast.add({ severity: "error", summary: "发送到 Ekaki 失败", detail: String(error), life: 8000 });
  }
}

app.registerExtension({
  name: "Ekaki.Bridge",
  commands: [{ id: command, label: "发送当前画布到 Ekaki", function: sendWorkflow }],
  menuCommands: [{ path: ["File"], commands: [command] }],
});
