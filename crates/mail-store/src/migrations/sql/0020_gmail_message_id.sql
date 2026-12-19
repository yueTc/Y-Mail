-- 网页接口的 ID 是不透明字符串，不能截断成 IMAP 的 32 位 UID。
ALTER TABLE message ADD COLUMN gmail_id TEXT;
CREATE UNIQUE INDEX idx_message_gmail ON message(account_id, gmail_id, folder_id)
    WHERE gmail_id IS NOT NULL;
