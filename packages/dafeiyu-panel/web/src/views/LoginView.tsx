/**
 * 登录：QQ / 微信 / B 站 的登录、扫码、重连全放这一页。
 *
 * 只做「发起 / 轮询 / 重连」这些动作；连接状态与证据仍留在各通道页与总览。
 * 所有写操作照旧走二次密码；面板不会自动重连。
 */
import { Btn, Card } from "../components/ui";
import { QqRelogin, WeChatConnection } from "./AccountView";
import { BiliLoginCard } from "./DutyView";

export function LoginView({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <div className="stack">
      <Card
        title="登录与重连"
        sub="QQ / 微信 / B 站 三个通道的登录动作集中在这里；掉线只展示证据，动手由你点"
      >
        <p className="muted small">
          QQ：快速登录或扫码重登（NapCat WebUI）。微信：重新探活 sidecar、必要时重启监听。
          B 站：扫码登录，凭证由插件自己写盘。下面每张卡的动作都需要二次密码。
        </p>
      </Card>

      <QqRelogin />

      <WeChatConnection />

      <BiliLoginCard />

      <Card title="面板账号" sub="面板自身的安全项在设置页">
        <Btn onClick={onOpenSettings}>去设置页改密码 / 校验审计链</Btn>
      </Card>
    </div>
  );
}
