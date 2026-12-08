if (!process.env.AGENTS_MONGODB_TEST_URL) {
  throw new Error(
    "Set AGENTS_MONGODB_TEST_URL to enable live tests explicitly",
  );
}
