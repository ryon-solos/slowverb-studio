export default async (req) => {
  const { pathname } = new URL(req.url);
  if (pathname === "/health") {
    return Response.json({
      ok: true,
      job_id: null,
      status: null,
      data: { server: "netlify", probe: true },
      error: null,
      next_action: "Netlify Server is running.",
    });
  }
  return Response.json(
    {
      ok: false,
      job_id: null,
      status: null,
      data: {},
      error: { code: "NOT_BUILT", message: "Backend build in progress." },
      next_action: "Wait for the next deploy.",
    },
    { status: 503 },
  );
};
