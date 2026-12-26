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

variable "initial_image" {
  description = "The image the stack is created with, from a main build of container.yml, pinned by digest. Deploys own it afterwards."
  type        = string

  validation {
    condition     = can(regex("^ghcr\\.io/the-running-dev/platform-authoring@sha256:[0-9a-f]{64}$", var.initial_image))
    error_message = "initial_image must be ghcr.io/the-running-dev/platform-authoring pinned by digest."
  }
}

variable "env" {
  description = "Plain stack values (private var-file): how authoring names itself to game-service, and optional caps."
  type        = map(string)

  validation {
    condition     = alltrue([for k in ["AUTHORING_GAME_ISSUER", "AUTHORING_GAME_AUDIENCE", "AUTHORING_GAME_KEY_ID"] : contains(keys(var.env), k)])
    error_message = "env needs AUTHORING_GAME_ISSUER, _AUDIENCE and _KEY_ID."
  }
}

variable "secrets" {
  description = "Secret stack values (private var-file)."
  type        = map(string)
  sensitive   = true

  validation {
    condition     = alltrue([for k in ["AUTHORING_SIGNING_KEY_PEM_B64", "AUTHORING_WEB_CLIENT_SECRET_B64"] : contains(keys(var.secrets), k)])
    error_message = "secrets needs AUTHORING_SIGNING_KEY_PEM_B64 and AUTHORING_WEB_CLIENT_SECRET_B64."
  }
}
