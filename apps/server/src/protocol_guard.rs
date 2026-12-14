//! The control protocol major, advertised on every response and required on browser input routes.
//! A loaded Web keeps working across deployments of the same major and stops only when it changes.
use axum::{
    extract::Request,
    http::{HeaderName, HeaderValue, Method},
    middleware::Next,
    response::{IntoResponse, Response},
};
use stoa_protocol::PROTOCOL_MAJOR;

use crate::AppError;

pub(crate) const HEADER: HeaderName = HeaderName::from_static("x-stoa-protocol");

fn marker() -> HeaderValue {
    HeaderValue::from(PROTOCOL_MAJOR)
}

pub(crate) async fn advertise(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(HEADER, marker());
    response
}

pub(crate) async fn fetch(request: Request, next: Next) -> Response {
    if matches!(
        *request.method(),
        Method::POST | Method::PUT | Method::DELETE
    ) {
        let mut markers = request.headers().get_all(HEADER).iter();
        if markers.next() != Some(&marker()) || markers.next().is_some() {
            return AppError::ReloadRequired.into_response();
        }
    }
    next.run(request).await
}

pub(crate) async fn socket(request: Request, next: Next) -> Response {
    let expected = PROTOCOL_MAJOR.to_string();
    let mut markers = url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
        .filter(|(name, _)| name == "protocol")
        .map(|(_, value)| value);
    if markers.next().as_deref() != Some(expected.as_str()) || markers.next().is_some() {
        return AppError::ReloadRequired.into_response();
    }
    next.run(request).await
}
