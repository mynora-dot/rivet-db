use crate::api::connection::{parse_connection_uri, ParseUriRequest, ParsedConnection};
use crate::api::protocol_v1::ApiError;

#[tauri::command]
pub fn connection_parse_uri(request: ParseUriRequest) -> Result<ParsedConnection, ApiError> {
    parse_connection_uri(&request)
}
