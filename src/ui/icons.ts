/**
 * 共享 SVG 图标（函数组件，跨窗口复用；项目规矩：不用 emoji 图标）。
 * 线性风格 + currentColor，随所在按钮的文字色走。
 */
import { h, type FunctionalComponent } from 'vue';

export interface IconProps {
  size?: number;
}

const svg = (paths: string[], size = 16, extra?: Record<string, string | number>) =>
  ((props: IconProps) => {
    // size 属性真正生效：此前组件不读 props，所有调用点的 :size 都被透传成无效属性（恒为 16）
    const s = props.size ?? size;
    return h(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: s,
        height: s,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 2,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'aria-hidden': 'true',
        ...extra,
      },
      paths.map((d) => h('path', { d, key: d })),
    );
  }) as FunctionalComponent<IconProps>;

/** 聊天气泡 */
export const IcChat = svg(['M21 11.5a8.4 8.4 0 0 1-8.5 8.4 8.9 8.9 0 0 1-3.8-.8L3 21l1.9-4.6a8.3 8.3 0 0 1-1-4A8.4 8.4 0 0 1 12.4 3a8.4 8.4 0 0 1 8.6 8.5Z']);

/** 麦克风 */
export const IcMic = svg(['M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z', 'M19 10v1a7 7 0 0 1-14 0v-1', 'M12 18v4']);

/** 发送（纸飞机） */
export const IcSend = svg(['M22 2 11 13', 'M22 2 15 22l-4-9-9-4 20-7Z']);

/** 停止（方块） */
export const IcStop = svg(['M6 6h12v12H6z'], 16, { fill: 'currentColor', 'stroke-width': 0 });

/** 工具（扳手）—— agent 工具调用卡片 */
export const IcTool = svg([
  'M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14 13l-3-3 3.7-3.7Z',
]);

/** 机器人 —— agent 标识 */
export const IcBot = svg([
  'M12 2v3',
  'M8 5h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3Z',
  'M9 11h.01',
  'M15 11h.01',
  'M9 15h6',
]);

/** 历史（时钟） */
export const IcHistory = svg(['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5', 'M12 7v5l3 2']);

/** 加号 */
export const IcPlus = svg(['M12 5v14', 'M5 12h14']);

/** 齿轮 */
export const IcGear = svg([
  'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  'M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h.1a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z',
]);

/** 关闭（叉） */
export const IcClose = svg(['M18 6 6 18', 'M6 6l12 12']);

/** 键盘（打字输入） */
export const IcKeyboard = svg([
  'M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z',
  'M6 10h.01',
  'M10 10h.01',
  'M14 10h.01',
  'M18 10h.01',
  'M8 14h8',
]);

/** 音量（动作自带语音标记） */
export const IcVolume = svg(['M11 5 6 9H3v6h3l5 4V5Z', 'M15.5 8.5a5 5 0 0 1 0 7']);

/** 地球（网页抓取/打开链接类工具） */
export const IcGlobe = svg([
  'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z',
  'M3.6 9h16.8M3.6 15h16.8',
  'M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18',
]);

/** 剪贴板（读写剪贴板工具） */
export const IcClipboard = svg([
  'M9 3h6a1 1 0 0 1 1 1v1a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
  'M16 4h2a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2',
  'M9 12h6M9 16h4',
]);

/** 闹钟（提醒/待办类工具） */
export const IcClock = svg([
  'M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z',
  'M12 9v4l2.5 2',
  'M4.5 3 2.5 5.5M19.5 3l2 2.5',
]);

/** 播放（实心三角） */
export const IcPlay = svg(
  ['M8 5.2v13.6a.6.6 0 0 0 .92.5l10.6-6.8a.6.6 0 0 0 0-1L8.92 4.7a.6.6 0 0 0-.92.5Z'],
  16,
  { fill: 'currentColor', 'stroke-width': 0 },
);

/** 暂停（双竖线） */
export const IcPause = svg(['M9 5v14', 'M15 5v14'], 16, { 'stroke-width': 3 });

/** 左尖角（上一位） */
export const IcChevronLeft = svg(['M14.5 5.5 8 12l6.5 6.5']);

/** 右尖角（下一位） */
export const IcChevronRight = svg(['M9.5 5.5 16 12l-6.5 6.5']);

/** 外链（右上箭头） */
export const IcArrowUpRight = svg(['M7 17 17 7', 'M9.5 7H17v7.5']);
