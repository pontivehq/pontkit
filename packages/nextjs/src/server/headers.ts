// The proxy's header rules live with the server SDK, which forwards the
// frontend API from its own auth route by the same rules (pontive-spec 52).
export { downstreamHeaders, upstreamHeaders } from "@pontive/server";
