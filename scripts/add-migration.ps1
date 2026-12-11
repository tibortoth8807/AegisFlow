# Creates an EF Core migration for the PostgreSQL schema.  ./scripts/add-migration.ps1 InitialCreate
param([Parameter(Mandatory = $true)][string]$Name)
dotnet tool update --global dotnet-ef | Out-Null
$env:Database__Provider = "Postgres"
$env:ConnectionStrings__AegisFlow = "Host=localhost;Database=aegisflow;Username=aegis;Password=aegis"
dotnet ef migrations add $Name --project src/AegisFlow.Infrastructure --startup-project src/AegisFlow.Api --output-dir Migrations
