-- 0019_search_fts_trigger_guard：邮件元数据更新只在"参与检索的字段"变化时才重建检索行。
-- 背景：message_fts_au 原来无条件重建整行，于是标已读、加红旗、正文状态变化这些和检索无关的
--       UPDATE 都会把该邮件的全文 trigram 重算一遍。实测 5000 封 × 1.5KB 正文全部标已读要 2.6 秒，
--       5 万封的账号就是 30 秒量级，而这段时间全进程的库锁一直被占着，界面和收信一起卡住。
-- 做法：触发器只在 subject / from_name / from_addr 真的变化时重建；正文变化仍由 message_body 的
--       ai/au 触发器负责（那两条本来就只在正文写入时触发）。
-- 说明：`AFTER UPDATE OF 列` 只能看出语句里提到了这几列，判断不了值是否真变，
--       所以还配一个 `IS NOT` 比较，避免"UPDATE 里带了 subject 但值没变"时白重建一次。

DROP TRIGGER IF EXISTS message_fts_au;

CREATE TRIGGER message_fts_au
AFTER UPDATE OF subject, from_name, from_addr ON message
WHEN new.subject IS NOT old.subject
    OR new.from_name IS NOT old.from_name
    OR new.from_addr IS NOT old.from_addr
BEGIN
    DELETE FROM message_fts WHERE rowid = old.id;
    INSERT INTO message_fts (rowid, subject, from_name, from_addr, body_text)
    VALUES (
        new.id,
        new.subject,
        new.from_name,
        new.from_addr,
        COALESCE((SELECT text_plain FROM message_body WHERE message_id = new.id), '')
    );
END;

-- 邮件行被"换编号"的场景不存在（id 是主键，不会 UPDATE），这里不额外处理。
-- 其它列（is_read / is_flagged / body_state / has_attachments / snippet）与检索无关，不再触发重建。

-- 顺带把"按账号 + 时间倒序"的索引补齐第三列 id。
-- 列表排序是 `ORDER BY m.date_utc DESC, m.id DESC`，索引只有 (account_id, date_utc) 时
-- SQLite 还得建临时 B 树再排一次；补上 id 之后整条 ORDER BY 都能靠索引顺序拿到。
DROP INDEX IF EXISTS idx_message_account_date;
CREATE INDEX IF NOT EXISTS idx_message_account_date_id
    ON message (account_id, date_utc DESC, id DESC);

-- 收信时每批都要算"这个账号现在多少封、多大体积"。`SUM(size)` 原本要回表读每一行，
-- 建一条 (account_id, size) 的覆盖索引之后，COUNT 和 SUM 都能只读索引。
CREATE INDEX IF NOT EXISTS idx_message_account_size ON message (account_id, size);
