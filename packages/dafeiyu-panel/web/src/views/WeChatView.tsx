/**
 * 微信：微信通道的一级入口。
 *
 * 只放微信自己的东西：通道配置（总开关 / 主人 / 群 / 限流 / 窗口几何）与会话入口。
 * 连接状态看「总览」；重连在「登录」页（QQ / 微信 / B 站登录集中一处）。
 * QQ 的连接 / 重登 / 配置在「QQ」页，两边的通道入口不再互相混放。
 */
import { Btn, Card } from "../components/ui";
import { WeChatConfigCard } from "./AccountView";

export function WeChatView({
  onOpenConversations,
  onOpenLogin,
}: {
  onOpenConversations: () => void;
  onOpenLogin: () => void;
}) {
  return (
    <div className="stack">
      <Card
        title="微信通道"
        sub="配置在这页；会话与记忆在「对话」页切到微信看；重连在「登录」页"
        actions={
          <div className="chips">
            <Btn className="btn-sm" onClick={onOpenConversations}>
              看微信会话与记忆
            </Btn>
            <Btn className="btn-sm" onClick={onOpenLogin}>
              登录页（重连）
            </Btn>
          </div>
        }
      >
        <p className="muted small">
          微信通道走本机微信客户端（UIA 模拟点击）：「在线」要求 sidecar 可达**且**微信客户端在跑
          （sidecar 枚举 weixin.exe 主窗口得出），只看探针会把「客户端关了」误报成在线。掉线只展示证据，重连由你手动点（在「登录」页）。
        </p>
      </Card>

      <WeChatConfigCard />
    </div>
  );
}
