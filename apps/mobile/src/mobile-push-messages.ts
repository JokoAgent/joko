export function groupPreviewCopy(locale: string) {
  return locale === "zh-CN" ? { label: "显示群消息预览", detail: "允许这部手机的推送通知显示群名、发言人和简短内容。" }
    : { label: "Show group message previews", detail: "Include the group, sender and a short excerpt in push notifications on this phone." };
}

const en = {
  "settings.notifications.title": "Task and group notifications",
  "settings.notifications.toggle": "Notify me about tasks and groups",
  "settings.notifications.description": "Receive task updates and messages that match each group’s notification settings.",
  "settings.notifications.preview": "Show reply previews",
  "settings.notifications.previewDescription": "Include a task title and short reply in completion notifications on this phone.",
  "settings.notifications.loading": "Loading notification settings…",
  "settings.notifications.disabled": "Off",
  "settings.notifications.waiting": "On · waiting for this phone to reconnect",
  "settings.notifications.syncing": "Registering this phone…",
  "settings.notifications.registered": "On · registered for the current Joko node",
  "settings.notifications.permissionDenied": "System notification permission is not granted.",
  "settings.notifications.unsupportedPlatform": "This Android build needs Firebase configuration for task notifications.",
  "settings.notifications.unsupportedNode": "The current Joko node needs a push provider for this phone.",
  "settings.notifications.error": "Notification registration could not be synchronized. Joko will retry on reconnect or foreground.",
  "settings.notifications.retirement": "A previous registration is still pending removal. Joko will retry before registering another profile."
} as const;

export const mobilePushMessages = {
  en,
  "zh-CN": {
    "settings.notifications.title": "任务和群消息通知",
    "settings.notifications.toggle": "接收任务和群消息通知",
    "settings.notifications.description": "接收任务完成、失败和待处理提醒。群消息按各群的通知设置提醒。",
    "settings.notifications.preview": "显示回复预览",
    "settings.notifications.previewDescription": "在这部手机的任务完成通知中显示标题和简短回复。",
    "settings.notifications.loading": "正在载入通知设置…",
    "settings.notifications.disabled": "已关闭",
    "settings.notifications.waiting": "已开启 · 正在等待这部手机重新连接",
    "settings.notifications.syncing": "正在注册这部手机…",
    "settings.notifications.registered": "已开启 · 已为当前 Joko 节点注册",
    "settings.notifications.permissionDenied": "尚未授予系统通知权限。",
    "settings.notifications.unsupportedPlatform": "此 Android 安装包需要 Firebase 配置才能接收任务通知。",
    "settings.notifications.unsupportedNode": "当前 Joko 节点需要为这部手机配置推送提供方。",
    "settings.notifications.error": "无法同步通知注册；Joko 会在重连或回到前台时重试。",
    "settings.notifications.retirement": "上一项注册仍待移除；移除前不会为其他配置注册，Joko 会继续重试。"
  },
  "zh-TW": {
    "settings.notifications.title": "任務通知",
    "settings.notifications.toggle": "任務需要處理時通知我",
    "settings.notifications.description": "當任務完成、失敗或等待你處理時接收通知。",
    "settings.notifications.preview": "顯示回覆預覽",
    "settings.notifications.previewDescription": "在這部手機的任務完成通知中顯示標題與簡短回覆。",
    "settings.notifications.loading": "正在載入通知設定…",
    "settings.notifications.disabled": "已關閉",
    "settings.notifications.waiting": "已開啟 · 正在等待這部手機重新連線",
    "settings.notifications.syncing": "正在註冊這部手機…",
    "settings.notifications.registered": "已開啟 · 已為目前的 Joko 節點註冊",
    "settings.notifications.permissionDenied": "尚未授予系統通知權限。",
    "settings.notifications.unsupportedPlatform": "此 Android 安裝版本需要 Firebase 設定才能接收任務通知。",
    "settings.notifications.unsupportedNode": "目前的 Joko 節點需要為這部手機設定推播提供者。",
    "settings.notifications.error": "無法同步通知註冊；Joko 會在重新連線或回到前景時重試。",
    "settings.notifications.retirement": "上一項註冊仍待移除；移除前不會為其他設定檔註冊，Joko 會繼續重試。"
  },
  ja: {
    "settings.notifications.title": "タスク通知",
    "settings.notifications.toggle": "タスクに対応が必要なときに通知",
    "settings.notifications.description": "タスクの完了、失敗、または対応待ちを通知します。",
    "settings.notifications.preview": "返信のプレビューを表示",
    "settings.notifications.previewDescription": "この端末の完了通知にタスク名と短い返信を表示します。",
    "settings.notifications.loading": "通知設定を読み込み中…",
    "settings.notifications.disabled": "オフ",
    "settings.notifications.waiting": "オン · この端末の再接続を待機中",
    "settings.notifications.syncing": "この端末を登録中…",
    "settings.notifications.registered": "オン · 現在の Joko ノードに登録済み",
    "settings.notifications.permissionDenied": "システムの通知権限が許可されていません。",
    "settings.notifications.unsupportedPlatform": "この Android ビルドでタスク通知を受け取るには Firebase の設定が必要です。",
    "settings.notifications.unsupportedNode": "現在の Joko ノードにこの端末用のプッシュプロバイダーを設定してください。",
    "settings.notifications.error": "通知登録を同期できませんでした。再接続時またはフォアグラウンド復帰時に再試行します。",
    "settings.notifications.retirement": "以前の登録の削除が保留中です。削除されるまで別のプロファイルは登録せず、再試行します。"
  },
  ko: {
    "settings.notifications.title": "작업 알림",
    "settings.notifications.toggle": "작업에 확인이 필요할 때 알림",
    "settings.notifications.description": "작업 완료, 실패 또는 응답 대기를 알립니다.",
    "settings.notifications.preview": "답변 미리보기 표시",
    "settings.notifications.previewDescription": "이 휴대전화의 완료 알림에 작업 제목과 짧은 답변을 표시합니다.",
    "settings.notifications.loading": "알림 설정 불러오는 중…",
    "settings.notifications.disabled": "꺼짐",
    "settings.notifications.waiting": "켜짐 · 이 휴대전화의 재연결 대기 중",
    "settings.notifications.syncing": "이 휴대전화 등록 중…",
    "settings.notifications.registered": "켜짐 · 현재 Joko 노드에 등록됨",
    "settings.notifications.permissionDenied": "시스템 알림 권한이 허용되지 않았습니다.",
    "settings.notifications.unsupportedPlatform": "이 Android 빌드에서 작업 알림을 받으려면 Firebase 구성이 필요합니다.",
    "settings.notifications.unsupportedNode": "현재 Joko 노드에 이 휴대전화의 푸시 공급자를 설정해야 합니다.",
    "settings.notifications.error": "알림 등록을 동기화하지 못했습니다. 다시 연결하거나 전경으로 돌아오면 재시도합니다.",
    "settings.notifications.retirement": "이전 등록 삭제가 보류 중입니다. 삭제 전에는 다른 프로필을 등록하지 않고 계속 재시도합니다."
  }
} as const;
