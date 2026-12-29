import { lazy, Suspense } from "react";
import { createBrowserRouter, Navigate, RouterProvider, useParams } from "react-router";
import { BASE_PATH } from "./data/product.ts";
import { attachRouter } from "./router.ts";
import { Loading, RouteError } from "./site/RouteError.tsx";

// The editor and its PDF libraries load only when a document route is opened.
const Editor = lazy(() => import("./App.tsx").then((module) => ({ default: module.Editor })));
const AppHome = lazy(() => import("./AppHome.tsx").then((module) => ({ default: module.AppHome })));

function EditorRoute() {
  const { id = "" } = useParams();
  const sessionId = decodeURIComponent(id);
  return (
    <div key={sessionId} className="page-transition app-route">
      <Suspense fallback={<Loading />}>
        <Editor key={sessionId} sessionId={sessionId} />
      </Suspense>
    </div>
  );
}

const router = createBrowserRouter([
  {
    path: "/",
    errorElement: <RouteError />,
    element: (
      <div className="page-transition app-route">
        <Suspense fallback={<Loading />}>
          <AppHome />
        </Suspense>
      </div>
    ),
  },
  { path: "/app", element: <Navigate to="/" replace /> },
  { path: "/edit/:id", Component: EditorRoute, errorElement: <RouteError /> },
  { path: "*", element: <Navigate to="/" replace /> },
], { basename: BASE_PATH });

attachRouter(router);

export function Root() {
  return <RouterProvider router={router} />;
}
