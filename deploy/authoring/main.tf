# The authoring stacks, at authoring.subzerodev.com, through modules/app of SubZeroDev.Infra. Two
# Portainer Git stacks: authoring (the service, pinned by every deploy) and authoring-platform
# (Postgres and the tunnel connector). Apply deploy/adventures-edge and deploy/game-api first; see
# README.md. Run through ./tofu.ps1.
terraform {
  required_version = ">= 1.10"

  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "5.28.1" }
    portainer  = { source = "portainer/portainer", version = "2.2.0" }
    github     = { source = "integrations/github", version = "6.13.0" }
    random     = { source = "hashicorp/random", version = "3.9.1" }
    http       = { source = "hashicorp/http", version = "3.6.3" }
  }

  # Bucket, key and endpoint come from backend.hcl (Git-ignored); R2 keys from AWS_ACCESS_KEY_ID and
  # AWS_SECRET_ACCESS_KEY, which tofu.ps1 maps from the R2_* variables.
  backend "s3" {
    region                      = "auto"
    use_lockfile                = true
    use_path_style              = true
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }

  encryption {
    key_provider "pbkdf2" "main" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "main" {
      keys = key_provider.pbkdf2.main
    }
    state {
      method   = method.aes_gcm.main
      enforced = true
    }
    plan {
      method   = method.aes_gcm.main
      enforced = true
    }
  }
}

provider "cloudflare" {} # CLOUDFLARE_API_TOKEN

provider "github" {
  owner = "The-Running-Dev" # GITHUB_TOKEN
}

# SubZeroDev.Infra has another owner, so the app record is written through this provider, not the module's.
provider "github" {
  alias = "infra"
  owner = "AbsoluteZeroDev" # GITHUB_TOKEN
}

provider "portainer" {
  endpoint = var.portainer_url
  api_key  = var.portainer_api_key
  custom_headers = {
    "CF-Access-Client-Id"     = var.cf_access_client_id
    "CF-Access-Client-Secret" = var.cf_access_client_secret
  }
}

module "app" {
  source = "git::https://github.com/The-Running-Dev/SubZeroDev.Infra.git//modules/app?ref=v2.8.0"

  name          = "authoring" # Stack and Compose project name; never changes
  repository    = "The-Running-Dev/SubZeroDev.Platform"
  compose_files = ["deploy/authoring/compose.yaml"]

  routes      = { authoring = "http://authoring:8080" }
  health_path = "/health/deployed"

  image = {
    variable = "AUTHORING_IMAGE"
    initial  = var.initial_image
  }

  env     = var.env
  secrets = var.secrets

  generated = ["POSTGRES_PASSWORD"]

  platform = {
    name          = "authoring-platform"
    compose_files = ["deploy/authoring/compose.platform.yaml"]
    shared_env    = ["POSTGRES_PASSWORD"]
  }

  deploy_switch       = "DEPLOY_AUTHORING_ENABLED"
  repository_settings = false # deploy/adventures-edge owns the environment and the dispatch app

  portainer_url = var.portainer_url
  portainer_credentials = {
    api_key              = var.portainer_api_key
    access_client_id     = var.cf_access_client_id
    access_client_secret = var.cf_access_client_secret
  }
  git_credentials = null # the repository is public
  registry_ids    = [1]  # the shared ghcr.io registry

  write_app_record = false # written below, through github.infra
}

# The record Infra's deploy workflow validates every dispatch against.
resource "github_actions_environment_variable" "app" {
  provider      = github.infra
  repository    = split("/", module.app.app_record.repository)[1]
  environment   = module.app.app_record.environment
  variable_name = module.app.app_record.variable_name
  value         = module.app.app_record.value
}

output "public_url" {
  value = "https://authoring.subzerodev.com"
}
