# Build from the repository root:  docker build -f src/AegisFlow.Api/Dockerfile -t aegisflow-api .
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY Directory.Build.props Directory.Packages.props global.json ./
COPY src/ src/
COPY processes/ processes/
COPY seed/ seed/
RUN dotnet publish src/AegisFlow.Api -c Release -o /app

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /app .
ENV ASPNETCORE_URLS=http://+:8080
EXPOSE 8080
USER app
ENTRYPOINT ["dotnet", "AegisFlow.Api.dll"]
