# Copy this file to deploy.config.ps1 (git-ignored) and fill in the real values. Never commit deploy.config.ps1.
# Shared settings for the deployment scripts in this folder. Edit the values below, nothing else.
$cfg = @{
  User         = '<ssh-user>'
  DbHost       = '<db-server-ip>'   # PostgreSQL server
  DbSshPort    = 22
  AppHost      = '<app-server-ip>'   # backend + frontend server
  AppSshPort   = 22
  AppDir       = '/var/www/html/engimate/backend'
  FeDir        = '/var/www/html/engimate/frontend/build'   # Apache DocumentRoot of engimate.pgnlng.co.id on the app server
  ApiUrl       = 'https://<your-domain>/api'
  LocalPgUser  = 'postgres'
  LocalDb      = 'hargasatuan'
}

function Exec([scriptblock]$Command) {
  & $Command
  if ($LASTEXITCODE -ne 0) { throw "Perintah gagal (exit $LASTEXITCODE): $Command" }
}
