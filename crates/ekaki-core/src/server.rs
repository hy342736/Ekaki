use crate::{comfy, context::CoreContext, library, llm, providers, rpc};
use axum::{
    extract::{
        rejection::JsonRejection,
        ws::{Message, WebSocketUpgrade},
        DefaultBodyLimit, Request, State,
    },
    http::{header::AUTHORIZATION, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use subtle::ConstantTimeEq;
use tokio::sync::broadcast::error::RecvError;

pub fn router(ctx: CoreContext, token: &str) -> Router {
    Router::new()
        .route(
            "/health",
            get(async || Json(serde_json::json!({"ok":true,"version":1}))),
        )
        .route("/rpc/{command}", post(rpc::rpc))
        .route("/stream/llm", post(stream))
        .route("/events", get(events))
        .route(
            "/media/comfy-output",
            get(comfy::output::serve_output_image),
        )
        .route(
            "/media/image-output/{filename}",
            get(providers::openai_images::serve_image),
        )
        .route(
            "/media/session-ref/{session_id}/{filename}",
            get(library::serve_session_ref),
        )
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(
            format!("Bearer {token}"),
            authorize,
        ))
        .with_state(ctx)
}

async fn authorize(State(expected): State<String>, request: Request, next: Next) -> Response {
    if request
        .headers()
        .get(AUTHORIZATION)
        .is_some_and(|header| bool::from(header.as_bytes().ct_eq(expected.as_bytes())))
    {
        next.run(request).await
    } else {
        StatusCode::UNAUTHORIZED.into_response()
    }
}

async fn stream(
    State(ctx): State<CoreContext>,
    request: Result<Json<llm::LlmFetchRequest>, JsonRejection>,
) -> Response {
    match request {
        Ok(Json(req)) => llm::fetch_llm_completion(ctx, req)
            .await
            .unwrap_or_else(rpc::bad_request),
        Err(e) => rpc::bad_request(e.body_text()),
    }
}

async fn events(State(ctx): State<CoreContext>, ws: WebSocketUpgrade) -> Response {
    let mut rx = ctx.events.subscribe();
    ws.on_upgrade(move |mut socket| async move {
        loop {
            tokio::select! {
                frame = socket.recv() => match frame {
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => continue,
                },
                event = rx.recv() => match event {
                    Ok(text) => {
                        if socket.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                },
            }
        }
    })
}

#[cfg(test)]
mod tests;
