# Vendored binaries

`SubZeroDev.MCP.Contracts.dll` is here because the package is not on a registry yet. Replace it with a
`PackageReference` once it is.

- Source: https://github.com/The-Running-Dev/SubZeroDev.MCP at commit
  `1e9e10d626cd95b4e411332f88190ccf6c2e4e9e`
- Licence: `LICENSE.SubZeroDev.MCP` (MIT)
- SHA-256: `6b15e44975fc7e88e407375695a8137e981531baa9270e4f45c42ce5f40efca3`
- Built with:

```sh
dotnet build dotnet/src/SubZeroDev.MCP.Contracts -c Release -p:DebugType=none -p:ContinuousIntegrationBuild=true -p:Deterministic=true -o out
```

`ValueCheck.cs` and `DescriptorShape.cs` beside this folder are copies of checks that are internal to
`SubZeroDev.MCP.Server` at the same commit.
