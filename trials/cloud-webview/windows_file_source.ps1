param([string]$Fixture)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Fixture file source'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(10, 100)
$form.ClientSize = New-Object System.Drawing.Size(165, 80)
$button = New-Object System.Windows.Forms.Button
$button.Text = 'Drag fixture file'
$button.Dock = 'Fill'
$button.Add_MouseDown({
    [Console]::WriteLine('drag-begin')
    $files = New-Object System.Collections.Specialized.StringCollection
    [void]$files.Add($Fixture)
    $data = New-Object System.Windows.Forms.DataObject
    $data.SetFileDropList($files)
    $effect = $button.DoDragDrop($data, [System.Windows.Forms.DragDropEffects]::Copy)
    [Console]::WriteLine("drag-end:$effect")
})
$form.Controls.Add($button)
$form.Add_Shown({ $form.Activate(); [Console]::WriteLine('ready') })
[void]$form.ShowDialog()
