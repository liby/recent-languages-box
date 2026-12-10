import { request } from "@octokit/request";

const { GH_TOKEN } = process.env;

export const githubRequest = request.defaults({
  headers: { authorization: `bearer ${GH_TOKEN}` },
});
