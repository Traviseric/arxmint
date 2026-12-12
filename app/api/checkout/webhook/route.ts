// Payment confirmation is internal to the status service. No production
// provider calls this URL. Old clients get a permanent, side-effect-free error.
export async function POST() {
  return Response.json({
    error: { code: "CALLBACK_RETIRED", message: "Use checkout status to check a payment." },
  }, { status: 410, headers: { "Cache-Control": "no-store" } });
}
