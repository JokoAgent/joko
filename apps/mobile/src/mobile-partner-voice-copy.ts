import type { MobileSupportedLocale } from "./mobile-locale-preference";

const en = {
  title: "Partner call", none: "None", start: "Start call", end: "End call", close: "Close", mute: "Mute", unmute: "Unmute",
  interrupt: "Interrupt reply", promote: "Send to task", models: "Realtime model", voice: "Voice", save: "Save voice",
  noModel: "Configure a realtime model on the host.", history: "Previous calls", user: "You", retry: "Retry",
  keep: "Keep talking", ending: "Ending in", connecting: "Connecting", listening: "Listening", speaking: "Speaking",
  reconnecting: "Reconnecting", ended: "Call ended", ready: "Ready", error: "Call unavailable", idle: "Partner call"
};
const copy: Record<MobileSupportedLocale, typeof en> = { en,
  "zh-CN": { title: "伙伴通话", none: "无", start: "开始通话", end: "结束通话", close: "关闭", mute: "静音", unmute: "取消静音",
    interrupt: "打断回复", promote: "交给原任务", models: "实时模型", voice: "音色", save: "保存音色",
    noModel: "请在宿主上配置实时语音模型。", history: "历史通话", user: "你", retry: "重试", keep: "继续通话",
    ending: "即将结束", connecting: "连接中", listening: "正在聆听", speaking: "正在回复", reconnecting: "正在重连", ended: "通话已结束", ready: "就绪", error: "通话不可用", idle: "伙伴通话" },
  "zh-TW": { title: "夥伴通話", none: "無", start: "開始通話", end: "結束通話", close: "關閉", mute: "靜音", unmute: "取消靜音",
    interrupt: "打斷回覆", promote: "交給原任務", models: "即時模型", voice: "音色", save: "儲存音色",
    noModel: "請在主機上設定即時語音模型。", history: "通話記錄", user: "你", retry: "重試", keep: "繼續通話",
    ending: "即將結束", connecting: "連線中", listening: "正在聆聽", speaking: "正在回覆", reconnecting: "重新連線中", ended: "通話已結束", ready: "就緒", error: "無法通話", idle: "夥伴通話" },
  ja: { title: "パートナー通話", none: "なし", start: "通話開始", end: "通話終了", close: "閉じる", mute: "ミュート", unmute: "ミュート解除",
    interrupt: "応答を中断", promote: "タスクに送る", models: "リアルタイムモデル", voice: "音声", save: "音声を保存",
    noModel: "ホストでリアルタイムモデルを設定してください。", history: "通話履歴", user: "あなた", retry: "再試行", keep: "通話を続ける",
    ending: "終了まで", connecting: "接続中", listening: "聞き取り中", speaking: "応答中", reconnecting: "再接続中", ended: "通話終了", ready: "準備完了", error: "通話できません", idle: "パートナー通話" },
  ko: { title: "파트너 통화", none: "없음", start: "통화 시작", end: "통화 종료", close: "닫기", mute: "음소거", unmute: "음소거 해제",
    interrupt: "응답 중단", promote: "작업으로 보내기", models: "실시간 모델", voice: "목소리", save: "목소리 저장",
    noModel: "호스트에서 실시간 모델을 설정하세요.", history: "통화 기록", user: "나", retry: "다시 시도", keep: "통화 계속",
    ending: "종료까지", connecting: "연결 중", listening: "듣는 중", speaking: "응답 중", reconnecting: "다시 연결 중", ended: "통화 종료", ready: "준비됨", error: "통화할 수 없음", idle: "파트너 통화" }
};
export const mobilePartnerVoiceCopy = (locale: MobileSupportedLocale) => copy[locale];
