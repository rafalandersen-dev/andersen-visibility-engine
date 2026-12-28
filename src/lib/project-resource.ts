// Fixed across the isolated issuer, credential store and request handler.
// No public endpoint is mounted. Never derive the audience from a request.
export const PROJECT_RESOURCE_URL = "https://milogrowth.com/api/mcp/project";

export const PROJECT_AUTHORIZATION_URL = PROJECT_RESOURCE_URL + "/authorize";
export const PROJECT_TOKEN_URL = PROJECT_RESOURCE_URL + "/token";
