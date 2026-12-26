variable "lab_image" {
  type        = string
  description = "Docker image reference for the disposable Terraform lab container."
  default     = "nginx:1.27.3-alpine"
}

variable "lab_network_name" {
  type        = string
  description = "Name of the disposable Docker network created by Terraform."
  default     = "incidentiq-lab-tf-net"
}

variable "lab_container_name" {
  type        = string
  description = "Name of the disposable Docker container created by Terraform."
  default     = "incidentiq-lab-tf-web"
}
