/** This is the complete project query vocabulary for installed services.
 * A plugin's own catalog can narrow it, never expand it. */
export const projectGithubReads = [
  "github_info", "github_list_tools",
  "get_repo", "list_branches", "list_branch_protection", "get_commit", "list_commits", "compare_commits",
  "get_contents", "get_file_contents", "get_readme", "get_tag", "list_tags", "list_forks", "list_stargazers",
  "get_pull_request", "list_pull_requests", "list_pull_request_commits", "list_pull_request_files",
  "list_pull_request_requested_reviewers", "list_pull_request_reviews", "list_pull_request_review_comments",
  "list_pull_request_review_threads", "list_check_runs_for_ref", "list_deployments",
  "get_issue", "list_issues", "list_sub_issues", "list_issue_comments", "get_label", "list_labels",
  "list_releases", "get_latest_release", "get_release_by_tag", "list_release_assets",
  "list_repo_languages", "list_repo_topics", "list_repo_collaborators", "list_repo_contributors",
  "get_user", "get_current_user", "list_user_orgs", "list_authenticated_user_repos", "list_notifications",
  "list_org_repos", "list_org_members", "list_org_teams", "list_team_repos", "list_team_members",
  "search_code", "search_repos", "search_users", "search_commits", "search_issues_and_prs",
  "list_workflows", "list_workflow_runs", "get_workflow_run", "list_workflow_run_jobs", "list_workflow_run_artifacts"
] as const;

export const projectFeishuReads = [
  "im_read_messages", "im_search_messages", "docx_read", "docx_read_outline", "docx_search_blocks",
  "wiki_list_spaces", "wiki_read", "wiki_list_children", "sheet_list_sheets", "sheet_read_range",
  "bitable_list_tables", "bitable_list_fields", "bitable_list_records"
] as const;
