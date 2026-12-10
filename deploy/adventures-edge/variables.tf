variable "state_passphrase" {
  description = "Encrypts the state and plans stored in R2."
  type        = string
  sensitive   = true
}

variable "portainer_url" {
  type    = string
  default = "https://containers.subzerodev.com"
}

variable "portainer_api_key" {
  type      = string
  sensitive = true
}

variable "cf_access_client_id" {
  description = "Cloudflare Access service token in front of Portainer."
  type        = string
  sensitive   = true
}

variable "cf_access_client_secret" {
  type      = string
  sensitive = true
}

variable "dispatch_app_client_id" {
  description = "Client ID (Iv...) of the GitHub App with only Actions: read and write on SubZeroDev.Infra; the deploy job mints a token from it to start the Infra deploy workflow."
  type        = string
}

variable "dispatch_app_private_key" {
  description = "That App's whole private key (.pem). tofu.ps1 reads it from the file DISPATCH_APP_KEY_PATH names."
  type        = string
  sensitive   = true
}

variable "health_route" {
  description = "Hostname label under subzerodev.com for the edge's own health check (owner ruling, 2026-11-26)."
  type        = string
  default     = "adventures-edge"
}

variable "initial_image" {
  description = "Edge image the stack is created with, ghcr.io/the-running-dev/platform-game-edge@sha256:..., from a main build of container.yml. Deploys own it afterwards."
  type        = string

  validation {
    condition     = can(regex("^ghcr\\.io/the-running-dev/platform-game-edge@sha256:[0-9a-f]{64}$", var.initial_image))
    error_message = "initial_image must be ghcr.io/the-running-dev/platform-game-edge pinned by digest."
  }
}
