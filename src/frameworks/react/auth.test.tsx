/** @vitest-environment jsdom */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { useState } from "react";
import { Provider, SignedIn, SignedOut, useAuthState } from "./index";
import { useProviderAuthState } from "./auth";
import type { AuthState, EnvConfig } from "@/types";

// The control components, tested for the thing that made them control
// components.
//
// <sb-signed-in> and <sb-signed-out> cached their child nodes on connect,
// removed them, and re-rendered them inside a <div> of their own. React went on
// believing those children were where it had put them, so anything it later
// wanted to update or remove was a node it could no longer find. These assert
// the property that failure violated: React's children stay React's, in the
// place React rendered them.
//
// The default vitest environment for this package is `node`, because ssr.test.ts
// asserts there is no DOM. The docblock above opts this file in without
// disturbing that.

const ENV: EnvConfig = {
  domain: "/__auth",
  appId: "test-app",
  projectId: "test-project",
  apiBaseUrl: "/__auth",
  signinUrl: "/signin",
  signupUrl: "/signup",
};

beforeEach(() => {
  // Short-circuits loadWebComponents() before it reaches the network. Without
  // it every render in this file fetches jsDelivr, which is slow, flaky, and
  // has nothing to do with what is under test.
  window.__saasbaseElementsLoaded = true;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function providerElement(): HTMLElement {
  const el = document.querySelector("sb-provider");

  if (!el) throw new Error("no <sb-provider> was rendered");

  return el as HTMLElement;
}

/** Publishes a session the way sb-provider's refreshAuthState() does. */
function publishAuth(detail: AuthState) {
  act(() => {
    providerElement().dispatchEvent(
      new CustomEvent<AuthState>("sb:auth-changed", {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
  });
}

describe("before the session resolves", () => {
  it("renders neither branch, because the interim answer is 'signed out'", () => {
    render(
      <Provider env={ENV}>
        <SignedIn>member</SignedIn>
        <SignedOut>stranger</SignedOut>
      </Provider>,
    );

    // Showing the signed-out branch here is the flash the `resolved` flag
    // exists to prevent: a signed-in user reads as a stranger until the refresh
    // cookie has been tried.
    expect(screen.queryByText("member")).toBeNull();
    expect(screen.queryByText("stranger")).toBeNull();
  });

  it("renders the fallback when one is given", () => {
    render(
      <Provider env={ENV}>
        <SignedOut fallback={<span>checking…</span>}>stranger</SignedOut>
      </Provider>,
    );

    expect(screen.getByText("checking…")).toBeTruthy();
  });
});

describe("once the provider publishes a session", () => {
  it("shows the signed-in branch to an authenticated user", () => {
    render(
      <Provider env={ENV}>
        <SignedIn>member</SignedIn>
        <SignedOut>stranger</SignedOut>
      </Provider>,
    );

    publishAuth({ isAuthenticated: true, resolved: true });

    expect(screen.getByText("member")).toBeTruthy();
    expect(screen.queryByText("stranger")).toBeNull();
  });

  it("shows the signed-out branch to everyone else", () => {
    render(
      <Provider env={ENV}>
        <SignedIn>member</SignedIn>
        <SignedOut>stranger</SignedOut>
      </Provider>,
    );

    publishAuth({ isAuthenticated: false, resolved: true });

    expect(screen.getByText("stranger")).toBeTruthy();
    expect(screen.queryByText("member")).toBeNull();
  });

  it("follows the session back out again on sign-out", () => {
    render(
      <Provider env={ENV}>
        <SignedIn>member</SignedIn>
        <SignedOut>stranger</SignedOut>
      </Provider>,
    );

    publishAuth({ isAuthenticated: true, resolved: true });
    publishAuth({ isAuthenticated: false, resolved: true });

    expect(screen.getByText("stranger")).toBeTruthy();
    expect(screen.queryByText("member")).toBeNull();
  });
});

describe("custody of the children", () => {
  it("renders no element of its own, and no wrapper around the children", () => {
    render(
      <Provider env={ENV}>
        <nav>
          <SignedIn>
            <a href="/profile">Profile</a>
          </SignedIn>
        </nav>
      </Provider>,
    );

    publishAuth({ isAuthenticated: true, resolved: true });

    // The old implementation put the link inside <sb-signed-in><div>. Both of
    // those are gone, so the link is exactly where the caller wrote it.
    expect(document.querySelector("sb-signed-in")).toBeNull();
    expect(screen.getByText("Profile").parentElement?.tagName).toBe("NAV");
  });

  it("lets React update and remove children across an auth transition", () => {
    function App() {
      const [label, setLabel] = useState("Profile");

      return (
        <Provider env={ENV}>
          <nav>
            <SignedIn>
              <a href="/profile">{label}</a>
              <button onClick={() => setLabel("Account")}>rename</button>
            </SignedIn>
          </nav>
        </Provider>
      );
    }

    render(<App />);
    publishAuth({ isAuthenticated: true, resolved: true });

    // Updating a child: the operation that used to reach for a node the element
    // had already relocated.
    act(() => {
      screen.getByText("rename").click();
    });
    expect(screen.getByText("Account")).toBeTruthy();

    // Removing the whole branch, which is the other half of the same problem.
    publishAuth({ isAuthenticated: false, resolved: true });
    expect(screen.queryByText("Account")).toBeNull();
    expect(document.querySelector("nav")?.children.length).toBe(0);
  });
});

describe("useProviderAuthState", () => {
  it("seeds from the element, for a Provider mounted after the session resolved", () => {
    // A Provider that mounts into a running application has missed the event.
    // The element still holds the answer on its `auth` property.
    const element = document.createElement("sb-late-provider");
    (element as unknown as { auth: AuthState }).auth = {
      isAuthenticated: true,
      resolved: true,
    };

    function Probe() {
      const auth = useProviderAuthState(element, "sb-late-provider");
      return <span>{auth.resolved ? String(auth.isAuthenticated) : "waiting"}</span>;
    }

    render(<Probe />);

    expect(screen.getByText("true")).toBeTruthy();
  });

  it("stays unresolved when the element has nothing to offer yet", () => {
    const element = document.createElement("sb-empty-provider");

    function Probe() {
      const auth = useProviderAuthState(element, "sb-empty-provider");
      return <span>{auth.resolved ? "resolved" : "waiting"}</span>;
    }

    render(<Probe />);

    expect(screen.getByText("waiting")).toBeTruthy();
  });
});

describe("useAuthState outside a Provider", () => {
  it("throws, rather than reporting a session that never resolves", () => {
    // Defaulting the context to an unresolved state would make this render
    // nothing, forever, with no indication why.
    vi.spyOn(console, "error").mockImplementation(() => {});

    // React 18 re-throws render errors through a synthetic event dispatch even
    // when a boundary catches them, and jsdom reports that as an uncaught error
    // with two full stack traces. Marking the event handled keeps the expected
    // throw out of the suite's output, where it would teach everyone to ignore
    // stack traces here.
    const swallow = (event: ErrorEvent) => event.preventDefault();
    window.addEventListener("error", swallow);

    function Orphan() {
      useAuthState();
      return null;
    }

    try {
      expect(() => render(<Orphan />)).toThrow(/outside <Provider>/);
    } finally {
      window.removeEventListener("error", swallow);
    }
  });
});
