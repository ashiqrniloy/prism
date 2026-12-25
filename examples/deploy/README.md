# Deployment recipes

Generate a project with `prism new host <cli|worker|server> <name> --deploy` to install these
recipes alongside a host. Use the generated project as the Docker build context or the systemd
worker directory. See the [deployment guide](../../docs/deploy.md) for configuration and commands.

Keep recipe changes in sync with `templates/deploy/`. The scaffold tests compare the generated
copies with these examples.
