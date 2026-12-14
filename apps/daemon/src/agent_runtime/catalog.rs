//! Model display choices from a Host's configured provider profile.
use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct ModelProfile {
    models: Vec<Value>,
    additions: Vec<Value>,
}

impl ModelProfile {
    pub(super) fn read(settings: &Value) -> Self {
        let entries = |field: &str| {
            settings[field]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|value| {
                    value["id"].as_str().is_some_and(|id| !id.is_empty())
                        && value["label"].is_string()
                })
                .cloned()
                .collect()
        };
        Self {
            models: entries("catalogModels"),
            additions: entries("catalogAdditionalModels"),
        }
    }

    pub(super) fn display(&self, provider: &str, advertised: Vec<Value>) -> Vec<Value> {
        let decorate = |source: &Value, existing: Option<&Value>| {
            let mut model = existing
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(configured) = source.as_object() {
                model.extend(configured.clone());
            }
            model.insert("provider".into(), json!(provider));
            Value::Object(model)
        };
        let mut models = if self.models.is_empty() {
            advertised
        } else {
            self.models
                .iter()
                .map(|model| {
                    decorate(
                        model,
                        advertised.iter().find(|item| item["id"] == model["id"]),
                    )
                })
                .collect()
        };
        for addition in &self.additions {
            if let Some(existing) = models
                .iter_mut()
                .find(|model| model["id"] == addition["id"])
            {
                *existing = decorate(addition, Some(existing));
            } else {
                models.push(decorate(addition, None));
            }
        }
        models
    }
}
