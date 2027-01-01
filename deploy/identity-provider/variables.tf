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

variable "admin_route" {
  description = "Hostname label under subzerodev.com that reaches Keycloak's admin side during an admin session, or null outside one (README.md, \"Admin sessions\"). Pass it with -var for the session only."
  type        = string
  default     = null

  validation {
    condition     = var.admin_route == null || can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", coalesce(var.admin_route, "x")))
    error_message = "admin_route must be a single DNS label (lowercase letters, digits and '-')."
  }
  validation {
    condition     = var.admin_route == null || !contains(["id", "@"], coalesce(var.admin_route, "x"))
    error_message = "admin_route must not be the public hostname."
  }
}

variable "backup" {
  description = "Where the scheduled backup goes and whom it is encrypted to (README.md, \"Backups\"): the R2 bucket, its S3 endpoint, and the owner's OpenPGP public key, base64. None of it is secret; it lives in the var-file."
  type = object({
    bucket     = string
    endpoint   = string
    public_key = string
  })

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.backup.bucket))
    error_message = "backup.bucket must be an R2 bucket name."
  }
  validation {
    condition     = can(regex("^https://[a-z0-9]+[.](eu[.])?r2[.]cloudflarestorage[.]com$", var.backup.endpoint))
    error_message = "backup.endpoint must be the account's R2 endpoint, https://<account id>.r2.cloudflarestorage.com."
  }
  validation {
    condition     = can(regex("^[A-Za-z0-9+/]{100,}={0,2}$", var.backup.public_key))
    error_message = "backup.public_key must be the exported public key, base64 on one line."
  }
}

variable "backup_access_key_id" {
  description = "Access key ID of the R2 token for the backup bucket only (Object Read & Write)."
  type        = string
  sensitive   = true
}

variable "backup_secret_access_key" {
  type      = string
  sensitive = true
}

variable "invite_client_secret" {
  description = "The members realm's invite-service client secret, which Keycloak generates. Read it in an admin session after `configure` has created the client (README.md, \"The invitation service\") and put it in the var-file."
  type        = string
  sensitive   = true
}

variable "academy_invite_client_secret" {
  description = "The academy realm's invite-service client secret. The academy admin session writes it into the var-file (README.md, \"The academy realm\")."
  type        = string
  sensitive   = true
  nullable    = false

  validation {
    condition     = length(trimspace(var.academy_invite_client_secret)) > 0
    error_message = "Set academy_invite_client_secret from the completed academy admin session; it must not be blank."
  }
  validation {
    condition     = var.academy_invite_client_secret != var.invite_client_secret
    error_message = "academy_invite_client_secret must not reuse the members invitation client's secret."
  }
}
