// Manager-AI actions for Hoppscotch on Dopame OS.
//
// The declared tools live in acde.config.jsonc (`actions`); this file answers
// them. It is served by server.ts at /__acde-actions.js and loaded by the shell
// (vendor/web/index.html) as a module, so the runtime resolves `acde:actions`.
//
// Everything here goes through the same HTTP API the page itself uses
// (/v1/auth/local, /graphql), which means an action can never do something the
// user could not do by clicking: the manager AI gets the app's own operations,
// not a side door into its database.
//
// Outside Dopame OS (a plain browser, `acdev eval` without the runtime modules)
// `acde:actions` does not resolve; the file then does nothing and the app keeps
// working as before.

const graphql = async (query, variables) => {
  const response = await fetch("/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ query, variables }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body || body.errors) {
    const message =
      body?.errors?.map((error) => error.message).join("; ") ??
      `${response.status} ${response.statusText}`
    throw new Error(message)
  }
  return body.data
}

const me = async () => {
  const data = await graphql("query { me { uid email } }")
  if (!data.me) throw new Error("not signed in")
  return data.me
}

/** A saved request body, in the shape the collection tree stores. */
const requestDocument = ({ title, method, url, exampleBody, exampleCode }) => {
  const base = {
    v: "1",
    name: title,
    method: method ?? "GET",
    endpoint: url,
    params: [],
    headers: [],
    preRequestScript: "",
    testScript: "",
    auth: { authType: "none", authActive: true },
    body: { contentType: null, body: null },
    requestVariables: [],
  }

  if (exampleBody === undefined) return JSON.stringify(base)

  // A saved example is what a mock server answers with, so the request carries
  // one: `responses` is keyed by an arbitrary id and the database derives
  // mockExamples from it.
  return JSON.stringify({
    ...base,
    responses: {
      example: {
        name: "example",
        originalRequest: base,
        code: exampleCode ?? 200,
        status: exampleCode === 201 ? "Created" : "OK",
        headers: [{ key: "content-type", value: "application/json" }],
        body: exampleBody,
      },
    },
  })
}

const handlers = {
  async sign_in(args) {
    if (typeof args.email !== "string" || typeof args.password !== "string") {
      return { error: { code: "bad_args", message: "email and password are required" } }
    }

    const response = await fetch("/v1/auth/local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ email: args.email, password: args.password }),
    })

    if (!response.ok) {
      const text = await response.text().catch(() => "")
      return {
        error: {
          code: response.status === 401 ? "bad_credentials" : "sign_in_failed",
          message: text || `${response.status} ${response.statusText}`,
        },
      }
    }

    const user = await me()
    return { ok: true, output: { uid: user.uid, email: user.email } }
  },

  async list_workspace() {
    const data = await graphql(`query {
      me { uid email environments { id name } RESTHistory(take: 20) { id } }
      rootRESTUserCollections { id title }
      myTeams { id name }
    }`)

    if (!data.me) return { error: { code: "not_signed_in", message: "sign in first" } }

    return {
      ok: true,
      output: {
        email: data.me.email,
        collections: data.rootRESTUserCollections ?? [],
        recentRequests: data.me.RESTHistory.length,
        environments: data.me.environments,
        teams: data.myTeams ?? [],
      },
    }
  },

  async create_collection(args) {
    const title = args.title
    if (typeof title !== "string" || title.trim() === "") {
      return { error: { code: "bad_args", message: "title is required" } }
    }

    if (typeof args.teamId === "string" && args.teamId !== "") {
      const data = await graphql(
        "mutation ($teamID: ID!, $title: String!) { createRootCollection(teamID: $teamID, title: $title) { id title } }",
        { teamID: args.teamId, title },
      )
      return { ok: true, output: { ...data.createRootCollection, workspace: "team" } }
    }

    const data = await graphql(
      "mutation ($title: String!) { createRESTRootUserCollection(title: $title) { id title } }",
      { title },
    )
    return { ok: true, output: { ...data.createRESTRootUserCollection, workspace: "personal" } }
  },

  async create_team_workspace(args) {
    const name = args.name
    if (typeof name !== "string" || name.trim() === "") {
      return { error: { code: "bad_args", message: "name is required" } }
    }

    const team = await graphql("mutation ($name: String!) { createTeam(name: $name) { id name } }", {
      name,
    })

    let collection = null
    if (typeof args.collectionTitle === "string" && args.collectionTitle !== "") {
      const created = await graphql(
        "mutation ($teamID: ID!, $title: String!) { createRootCollection(teamID: $teamID, title: $title) { id title } }",
        { teamID: team.createTeam.id, title: args.collectionTitle },
      )
      collection = created.createRootCollection
    }

    return { ok: true, output: { team: team.createTeam, collection } }
  },

  async save_request(args) {
    const { collectionId, title } = args
    if (typeof collectionId !== "string" || collectionId === "") {
      return { error: { code: "bad_args", message: "collectionId is required" } }
    }
    if (typeof title !== "string" || title.trim() === "") {
      return { error: { code: "bad_args", message: "title is required" } }
    }
    if (typeof args.url !== "string" || args.url.trim() === "") {
      return { error: { code: "bad_args", message: "url is required" } }
    }

    const data = await graphql(
      `mutation ($collectionID: ID!, $title: String!, $request: String!) {
        createRESTUserRequest(collectionID: $collectionID, title: $title, request: $request) { id title }
      }`,
      {
        collectionID: collectionId,
        title,
        request: requestDocument({
          title,
          method: args.method,
          url: args.url,
          exampleBody: args.exampleBody,
          exampleCode: args.exampleCode,
        }),
      },
    )

    return { ok: true, output: data.createRESTUserRequest }
  },

  async create_mock_server(args) {
    const { collectionId, name } = args
    if (typeof collectionId !== "string" || collectionId === "") {
      return { error: { code: "bad_args", message: "collectionId is required" } }
    }
    if (typeof name !== "string" || name.trim() === "") {
      return { error: { code: "bad_args", message: "name is required" } }
    }

    const data = await graphql(
      `mutation ($input: CreateMockServerInput!) {
        createMockServer(input: $input) { id name serverUrlPathBased }
      }`,
      { input: { name, collectionID: collectionId, workspaceType: "USER", isPublic: true } },
    )

    return { ok: true, output: data.createMockServer }
  },

  async send_request(args) {
    const url = args.url
    if (typeof url !== "string" || url.trim() === "") {
      return { error: { code: "bad_args", message: "url is required" } }
    }

    // The same path the Send button takes: through /proxy, so a third-party
    // API is not stopped by CORS and a mock address stays on this machine.
    const headers = {}
    for (const [key, value] of Object.entries(args.headers ?? {})) {
      if (typeof value === "string") headers[key] = value
    }

    let response
    try {
      response = await fetch("/proxy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ url, method: args.method ?? "GET", headers }),
      })
    } catch (error) {
      return { error: { code: "failed", message: String(error?.message ?? error) } }
    }

    const body = await response.json().catch(() => null)
    if (!body || body.success !== true) {
      return { error: { code: "failed", message: body?.message ?? `proxy answered ${response.status}` } }
    }

    const text = Buffer.from(body.data ?? "", "base64").toString("utf8")
    return {
      ok: true,
      output: {
        status: body.status,
        statusText: body.statusText,
        contentType: body.headers?.["content-type"] ?? null,
        body: text.length > 2000 ? `${text.slice(0, 2000)}…` : text,
      },
    }
  },

  async create_environment(args) {
    const name = args.name
    if (typeof name !== "string" || name.trim() === "") {
      return { error: { code: "bad_args", message: "name is required" } }
    }

    const variables = Array.isArray(args.variables) ? args.variables : []
    const cleaned = []
    for (const variable of variables) {
      if (typeof variable?.key !== "string" || variable.key === "") {
        return { error: { code: "bad_args", message: "every variable needs a key" } }
      }
      cleaned.push({ key: variable.key, value: String(variable.value ?? ""), secret: false })
    }

    const data = await graphql(
      `mutation ($name: String!, $variables: String!) {
        createUserEnvironment(name: $name, variables: $variables) { id name }
      }`,
      { name, variables: JSON.stringify(cleaned) },
    )

    return { ok: true, output: data.createUserEnvironment }
  },
}

const boot = async () => {
  let actions
  try {
    actions = (await import("acde:actions")).actions
  } catch {
    // Not running inside Dopame OS: there is nobody to answer.
    return
  }

  for (const [name, handler] of Object.entries(handlers)) {
    actions.handle(name, async (args) => {
      try {
        return await handler(args ?? {})
      } catch (error) {
        return { error: { code: "failed", message: String(error?.message ?? error) } }
      }
    })
  }

  // A small marker so the page and the tests can tell the handlers are live.
  globalThis.__acdeActions = Object.keys(handlers)
}

await boot()