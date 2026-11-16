//! 应用公告订阅（参考 BUG Clicker notice-feed）：每 6h 从仓库根拉 `notice.json`，
//! 供设置页「关于」展示迁移公告/紧急提示。
//! 安全姿势照搬：≤32KB、10s 超时、字段白名单清洗、版本区间过滤、i18n 回退。
//! 公告源：<repo>/HEAD/notice.json，发布即改仓库文件，无需发版。

use serde::{Deserialize, Serialize};

pub const MAX_BYTES: usize = 32 * 1024;
/// 公告源地址（仓库根 notice.json；随仓库走）
pub const FEED_URL: &str = "https://raw.githubusercontent.com/Mrzhuo2022/pet/HEAD/notice.json";

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Notice {
    pub id: String,
    pub date: String,
    /// info | warn
    pub level: String,
    /// 最后可见日 "YYYY-MM-DD"（空 = 永久）
    pub until: String,
    /// 版本区间（含端点；空 = 不限）
    pub min_version: String,
    pub max_version: String,
    pub title: String,
    pub items: Vec<String>,
}

impl Default for Notice {
    fn default() -> Self {
        Self {
            id: String::new(),
            date: String::new(),
            level: "info".into(),
            until: String::new(),
            min_version: String::new(),
            max_version: String::new(),
            title: String::new(),
            items: Vec::new(),
        }
    }
}

/// 版本比较：忽略 -dev 等后缀，逐段数值比较
pub fn ver_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let bare = |v: &str| -> Vec<u64> {
        v.split('-')
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.trim().parse::<u64>().unwrap_or(0))
            .collect()
    };
    let (va, vb) = (bare(a), bare(b));
    for i in 0..3 {
        let (x, y) = (va.get(i).copied().unwrap_or(0), vb.get(i).copied().unwrap_or(0));
        if x != y {
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

fn clean_text(v: &serde_json::Value, max: usize) -> String {
    v.as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect()
}

/// 校验 + 过滤：id/date 必需、until 未过期、版本区间命中才返回
pub fn filter_notice(v: &serde_json::Value, now: chrono::NaiveDate, version: &str) -> Option<Notice> {
    let id = clean_text(v.get("id")?, 60);
    if id.is_empty() {
        return None;
    }
    let date = clean_text(v.get("date").unwrap_or(&serde_json::Value::Null), 10);
    let level = match v.get("level").and_then(|x| x.as_str()) {
        Some("warn") => "warn".to_string(),
        _ => "info".to_string(),
    };
    let until = clean_text(v.get("until").unwrap_or(&serde_json::Value::Null), 10);
    if let Ok(d) = chrono::NaiveDate::parse_from_str(&until, "%Y-%m-%d")
        && now > d {
            return None;
        }
    let min_version = clean_text(v.get("minVersion").unwrap_or(&serde_json::Value::Null), 16);
    let max_version = clean_text(v.get("maxVersion").unwrap_or(&serde_json::Value::Null), 16);
    if !min_version.is_empty() && ver_cmp(version, &min_version) == std::cmp::Ordering::Less {
        return None;
    }
    if !max_version.is_empty() && ver_cmp(version, &max_version) == std::cmp::Ordering::Greater {
        return None;
    }
    // 文案：zh → 任何可用语言（简化自 BUG 的 zh/zhcn → ko → 首个回退链）
    let text = v.get("text").unwrap_or(&serde_json::Value::Null);
    let text = ["zh", "zhcn", "zhCn", "ko", "en", "ja"]
        .iter()
        .find(|l| text.get(*l).map(|t| t.get("title").is_some()).unwrap_or(false))
        .and_then(|l| text.get(*l))?;
    let title = clean_text(text.get("title")?, 80);
    if title.is_empty() {
        return None;
    }
    let items = text
        .get("items")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .take(5)
                .map(|i| clean_text(i, 200))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    Some(Notice { id, date, level, until, min_version, max_version, title, items })
}

/// 拉取 + 清洗（超时 10s、大小上限；失败静默返回 None）
pub async fn fetch_notice(version: &str) -> Option<Notice> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .ok()?;
    let resp = client.get(FEED_URL).send().await.ok()?;
    // 逐块累加并即时限长：chunked 响应没有 content-length，
    // 不能等 bytes() 全量读入后才检查上限
    let mut resp = resp;
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if buf.len() + chunk.len() > MAX_BYTES {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    let v: serde_json::Value = serde_json::from_slice(&buf).ok()?;
    let today = chrono::Local::now().date_naive();
    filter_notice(&v, today, version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ver_cmp_handles_suffix_and_segments() {
        use std::cmp::Ordering::*;
        assert_eq!(ver_cmp("0.2.0-dev", "0.2.0"), Equal);
        assert_eq!(ver_cmp("0.2.1", "0.2.0"), Greater);
        assert_eq!(ver_cmp("0.10.0", "0.9.9"), Greater);
        assert_eq!(ver_cmp("0.1.0", "0.2.0"), Less);
        assert_eq!(ver_cmp("0.2", "0.2.0"), Equal);
    }

    #[test]
    fn filter_by_until_and_version_range() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"id":"n1","date":"2026-11-07","level":"warn","until":"2026-12-31",
                "minVersion":"0.2.0","maxVersion":"0.3.0",
                "text":{"zh":{"title":"升级提示","items":["先看公告再升级"]}}}"#,
        )
        .unwrap();
        let today = chrono::NaiveDate::from_ymd_opt(2026, 11, 20).unwrap();
        assert!(filter_notice(&v, today, "0.2.0-dev").is_some());
        // 版本区间外
        assert!(filter_notice(&v, today, "0.1.0").is_none());
        assert!(filter_notice(&v, today, "0.3.1").is_none());
        // 过期
        let past = chrono::NaiveDate::from_ymd_opt(2027, 1, 2).unwrap();
        assert!(filter_notice(&v, past, "0.2.0").is_none());
    }

    #[test]
    fn items_capped_and_control_chars_stripped() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"id":"n2","date":"2026-11-07",
                "text":{"zh":{"title":"t","items":["a\tb","第二","第三","第四","第五","第六"]}}}"#,
        )
        .unwrap();
        let today = chrono::NaiveDate::from_ymd_opt(2026, 11, 7).unwrap();
        let n = filter_notice(&v, today, "0.2.0").unwrap();
        assert!(n.items.len() <= 5);
        assert!(n.items.iter().all(|i| !i.contains('\t')), "控制字符应被剥离");
    }
}
