# Minimal pinned Terraform workspace creating one lab-labelled network and container.
terraform {
  required_version = ">= 1.9.0, < 2.0.0"
  required_providers {
    docker = {
      source  = "kreuzwerker/docker"
      version = "3.0.2"
    }
  }
}

provider "docker" {}

resource "docker_network" "lab" {
  name   = var.lab_network_name
  driver = "bridge"

  # A fixed range, because a host with many networks has no free default range left.
  ipam_config {
    subnet = var.lab_subnet
  }

  labels {
    label = "incidentiq.lab"
    value = "true"
  }
}

resource "docker_image" "lab" {
  name         = var.lab_image
  keep_locally = true
}

resource "docker_container" "lab" {
  name    = var.lab_container_name
  image   = docker_image.lab.image_id
  restart = "no"
  memory  = 64

  networks_advanced {
    name = docker_network.lab.name
  }

  labels {
    label = "incidentiq.lab"
    value = "true"
  }

  labels {
    label = "com.docker.compose.project"
    value = "incidentiq"
  }
}
