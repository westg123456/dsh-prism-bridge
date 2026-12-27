# Load a private copy of one Prism export with the installed Windows decoders.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
$script:area = [long]0
$script:w = 0
$script:h = 0
function Read-PrismPixels($image) {
  $w = $image.PixelWidth
  $h = $image.PixelHeight
  if ($w -lt 1 -or $h -lt 1 -or $w -gt 32768 -or $h -gt 32768) {throw 'Image dimensions out of range'}
  if (!$script:w) { $script:w=$w; $script:h=$h }
  $script:area += [long]$w*$h
  if ($script:area -gt 64000000) {throw 'Export exceeds 64 million pixels'}
  $decoded = [Windows.Media.Imaging.FormatConvertedBitmap]::new($image,[Windows.Media.PixelFormats]::Bgra32,$null,0)
  $stride = 4*$w
  $strip = [byte[]]::new(32*$stride)
  for ($y=0; $y -lt $h; $y+=32) {
    $rect=[Windows.Int32Rect]::new(0,$y,$w,[Math]::Min(32,$h-$y))
    $decoded.CopyPixels($rect,$strip,$stride,0)
  }
}
$file = [IO.File]::OpenRead($env:PRISM_IMAGE_PATH)
try {
  if ($env:PRISM_IMAGE_KIND -eq 'tif') {
    $decoder = [Windows.Media.Imaging.TiffBitmapDecoder]::new($file,[Windows.Media.Imaging.BitmapCreateOptions]::IgnoreColorProfile,[Windows.Media.Imaging.BitmapCacheOption]::OnDemand)
    $count=$decoder.Frames.Count
    if($count -lt 1 -or $count -gt 32){throw 'Invalid TIFF frame count'}
    foreach($frame in $decoder.Frames) {Read-PrismPixels $frame}
  } elseif ($env:PRISM_IMAGE_KIND -eq 'pdf') {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $pdfType=[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
    $streamType=[Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
    $optionsType=[Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]
    $methods=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1}
    $loader=$methods | Where-Object {$_.IsGenericMethod -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1'} | Select-Object -First 1
    $renderer=$methods | Where-Object {$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'} | Select-Object -First 1
    $reader=[IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($file)
    $operation=$pdfType::LoadFromStreamAsync($reader)
    $task=$loader.MakeGenericMethod($pdfType).Invoke($null,@($operation))
    $doc=$task.GetAwaiter().GetResult()
    $count=$doc.PageCount
    if($count -lt 1 -or $count -gt 32 -or $doc.IsPasswordProtected){throw 'Invalid or protected PDF'}
    for ($idx=0;$idx -lt $count;$idx++) {
      $page=$doc.GetPage([uint32]$idx)
      $output=$streamType::new()
      try {
        $x=$page.Size.Width; $y=$page.Size.Height
        if($x -le 0 -or $y -le 0 -or $x -gt 65536 -or $y -gt 65536){throw 'Invalid PDF geometry'}
        $opts=$optionsType::new()
        $ratio=[Math]::Min([double]1,1600.0/[Math]::Max($x,$y))
        $opts.DestinationWidth=[uint32][Math]::Max(1.0,$x*$ratio)
        $opts.DestinationHeight=[uint32][Math]::Max(1.0,$y*$ratio)
        $action=$page.RenderToStreamAsync($output,$opts)
        $renderTask=$renderer.Invoke($null,@($action))
        $renderTask.GetAwaiter().GetResult() | Out-Null
        $output.Seek(0)
        $pixels=[IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($output)
        $decoder=[Windows.Media.Imaging.BitmapDecoder]::Create($pixels,[Windows.Media.Imaging.BitmapCreateOptions]::IgnoreColorProfile,[Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
        if($decoder.Frames.Count -ne 1){throw 'Invalid page raster'}
        Read-PrismPixels $decoder.Frames[0]
      } finally {$output.Dispose(); $page.Dispose()}
    }
  } else {throw 'Invalid format'}
  @{width=$script:w; height=$script:h; frames=$count; decodedPixels=$script:area} | ConvertTo-Json -Compress
} finally { $file.Dispose() }
