//! 行内转圈：表示"这件事正在后台做"，只占一小圈，不挡屏幕、不锁操作。
//!
//! 用在翻译、摘要、润色这类慢请求上：按钮变成不可再点的状态，进度用这个小圈表示，
//! 而不是把按钮文字换成"翻译中……"或者用一个遮罩把整个弹窗按住。
//!
//! 无障碍：`role="status"` 让读屏软件把 `label` 念出来；转圈本身对读屏是装饰。

export interface InlineSpinnerProps {
  /** 读屏软件念的文字，比如"正在翻译这封邮件"。 */
  label: string;
  /** 附加的类名，一般不用传。 */
  className?: string;
}

export default function InlineSpinner({ label, className }: InlineSpinnerProps) {
  return (
    <span
      className={className === undefined ? "inline-spinner" : `inline-spinner ${className}`}
      role="status"
      aria-live="polite"
      aria-label={label}
    >
      <span className="inline-spinner-circle" aria-hidden="true" />
    </span>
  );
}
