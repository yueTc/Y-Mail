//! Gmail 的长编号跟随本地行，旧邮件按同账号、文件夹、信头和收件时间认领。
use crate::{NewMessage, Store, StoreError};
use rusqlite::{params, OptionalExtension};

pub struct GmailIdentity {
    pub remote: Option<String>,
    pub header: String,
    pub date: String,
}

impl Store {
    pub fn gmail_identity(&self, account: i64, local: i64) -> Result<Option<GmailIdentity>, StoreError> {
        Ok(self.conn().query_row(
            "SELECT gmail_id, COALESCE(message_id_header,''),date_utc FROM message WHERE account_id=?1 AND id=?2",
            params![account,local],|r|Ok(GmailIdentity{remote:r.get(0)?,header:r.get(1)?,date:r.get(2)?})).optional()?)
    }

    pub fn gmail_known(&self, account: i64, remote: &str) -> Result<bool, StoreError> {
        Ok(self.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM message WHERE account_id=?1 AND gmail_id=?2)",
            params![account, remote],
            |r| r.get(0),
        )?)
    }

    /// 一封信的多个标签一起落库。新行用本文件夹中未占用的本地序号，绝不向 IMAP 发送。
    pub fn save_gmail_message(
        &self,
        remote: &str,
        mut msg: NewMessage,
        folders: &[i64],
    ) -> Result<Vec<i64>, StoreError> {
        if folders.is_empty() || remote.is_empty() {
            return Err(StoreError::InvalidData("缺少邮件编号或文件夹".into()));
        }
        let tx = self.conn().unchecked_transaction()?;
        let mut inserted = Vec::new();
        let account = msg.account_id;
        let header = msg.message_id_header.trim().trim_matches(['<', '>']).to_string();
        let bracketed = format!("<{header}>");
        for &folder in folders {
            let known: Option<i64> = tx
                .query_row(
                    "SELECT id FROM message WHERE account_id=?1 AND folder_id=?2 AND gmail_id=?3",
                    params![account, folder, remote],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(id) = known {
                tx.execute(
                    "UPDATE message SET is_flagged=?2 WHERE id=?1 AND flag_pending=0 AND is_flagged<>?2",
                    params![id, msg.is_flagged],
                )?;
                continue;
            }
            let old: Option<i64> = if header.is_empty() {
                None
            } else {
                tx.query_row(
                    "SELECT MIN(id) FROM message WHERE account_id=?1 AND folder_id=?2
                  AND gmail_id IS NULL AND message_id_header IN (?3,?4)
                  AND unixepoch(date_utc)=unixepoch(?5) HAVING COUNT(*)=1",
                    params![account, folder, header, bracketed, msg.date_utc],
                    |r| r.get(0),
                )
                .optional()?
            };
            let id = if let Some(old) = old {
                old
            } else {
                msg.folder_id = folder;
                msg.uid = tx.query_row(
                    "SELECT COALESCE(MAX(uid),0)+1 FROM message WHERE folder_id=?1",
                    [folder],
                    |r| r.get(0),
                )?;
                let ids = Self::insert_rows(&tx, std::slice::from_ref(&msg))?;
                let id = *ids
                    .first()
                    .ok_or_else(|| StoreError::InvalidData("邮件编号冲突".into()))?;
                inserted.push(id);
                id
            };
            tx.execute("UPDATE message SET gmail_id=?2 WHERE id=?1", params![id, remote])?;
        }
        Self::remove_gmail_labels(&tx, account, remote, folders)?;
        tx.commit()?;
        Ok(inserted)
    }

    fn remove_gmail_labels(
        tx: &rusqlite::Transaction<'_>,
        account: i64,
        remote: &str,
        keep: &[i64],
    ) -> Result<(), StoreError> {
        let mut stmt = tx.prepare("SELECT folder_id FROM message WHERE account_id=?1 AND gmail_id=?2")?;
        let folders = stmt
            .query_map(params![account, remote], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for folder in folders {
            if !keep.contains(&folder) {
                tx.execute(
                    "DELETE FROM message WHERE account_id=?1 AND gmail_id=?2 AND folder_id=?3",
                    params![account, remote, folder],
                )?;
                tx.execute("UPDATE folder SET unread_count=(SELECT COUNT(*) FROM message WHERE folder_id=?1 AND is_read=0) WHERE id=?1",[folder])?;
            }
        }
        Ok(())
    }

    pub fn remove_gmail_message(&self, account: i64, remote: &str) -> Result<(), StoreError> {
        let tx = self.conn().unchecked_transaction()?;
        Self::remove_gmail_labels(&tx, account, remote, &[])?;
        tx.commit()?;
        Ok(())
    }

    pub fn confirm_gmail_star(&self, local: i64, flagged: bool) -> Result<(), StoreError> {
        self.conn().execute(
            "UPDATE message SET flag_pending=0 WHERE id=?1 AND is_flagged=?2",
            params![local, flagged],
        )?;
        Ok(())
    }
}
